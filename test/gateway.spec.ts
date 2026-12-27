import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { createServer, Server } from "http";
import { AddressInfo } from "net";
import { sign } from "jsonwebtoken";
import request from "supertest";
import { AppModule } from "../apps/gateway/src/app.module";
import { mountProxies } from "../apps/gateway/src/proxy";

// Fake upstream: echoes what it received so we can check what the gateway forwarded.
function fakeService(name: string): Promise<Server> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const reply = () => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ service: name, method: req.method, url: req.url, body,
          correlationId: req.headers["x-correlation-id"],
          userId: req.headers["x-user-id"], authorization: req.headers.authorization }));
      };
      if (req.url?.includes("slow")) setTimeout(reply, 1000);
      else reply();
    });
  });
  return new Promise((resolve) => server.listen(0, () => resolve(server)));
}
const url = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;

const SECRET = "test-secret";
const token = (sub = "u1", secret = SECRET, expiresIn: number | string = "1h") =>
  sign({ sub }, secret, { algorithm: "HS256", expiresIn } as object);
const bearer = (t = token()) => `Bearer ${t}`;

describe("gateway routing", () => {
  let app: INestApplication;
  let catalog: Server, inventory: Server, checkout: Server;

  beforeAll(async () => {
    [catalog, inventory, checkout] = await Promise.all(
      ["catalog", "inventory", "checkout"].map(fakeService),
    );
    process.env.REDIS_URL = "redis://127.0.0.1:1";
    process.env.CATALOG_URL = url(catalog);
    process.env.INVENTORY_URL = url(inventory);
    process.env.CHECKOUT_URL = url(checkout);
    process.env.PROXY_TIMEOUT_MS = "300";
    process.env.JWT_SECRET = SECRET;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    // bodyParser off: the gateway must stream bodies untouched (webhook HMAC).
    app = moduleRef.createNestApplication({ bodyParser: false });
    mountProxies(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    [catalog, inventory, checkout].forEach((s) => s.close());
  });

  it.each([
    ["get", "/api/stores/s1/products", "catalog"],
    ["post", "/api/cart/reserve", "inventory"],
    ["post", "/api/checkout", "checkout"],
    ["get", "/api/orders/o1", "checkout"],
    ["post", "/api/payments/webhook", "checkout"],
  ] as const)("%s %s goes to %s with the path unchanged", async (method, path, service) => {
    const res = await request(app.getHttpServer())[method](path).set("Authorization", bearer()).expect(200);
    expect(res.body).toMatchObject({ service, url: path });
  });

  it("keeps connections alive: upstream sockets are reused, the client is not told to close", async () => {
    let sockets = 0;
    const count = () => sockets++;
    catalog.on("connection", count);
    try {
      // fetch keeps connections alive like real clients (supertest asks to close).
      const server = app.getHttpServer();
      if (!server.listening) await new Promise<void>((r) => server.listen(0, r));
      for (let i = 0; i < 5; i++) {
        const r = await fetch(`${url(server)}/api/stores/s1/products`);
        expect(r.status).toBe(200);
        expect(r.headers.get("connection")).not.toBe("close");
        await r.text();
      }
      expect(sockets).toBe(1); // one gateway→catalog connection for all five
    } finally {
      catalog.off("connection", count);
    }
  });

  it("passes the client's X-Correlation-Id through", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/stores/s1/products").set("X-Correlation-Id", "abc-123").expect(200);
    expect(res.body.correlationId).toBe("abc-123");
    expect(res.headers["x-correlation-id"]).toBe("abc-123");
  });

  it("generates an X-Correlation-Id when the client sent none", async () => {
    const res = await request(app.getHttpServer()).get("/api/stores/s1/products").expect(200);
    expect(res.body.correlationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers["x-correlation-id"]).toBe(res.body.correlationId);
  });

  // Untrusted input ends up in every log line and event: accept only short, plain IDs.
  it.each([
    ["log-injection payload", 'x","level":"error","msg":"payment failed'],
    ["oversized value", "a".repeat(65)],
    ["duplicate headers joined by Node", "id-1, id-2"],
  ])("replaces an invalid X-Correlation-Id (%s) with a fresh one", async (_case, bad) => {
    const res = await request(app.getHttpServer())
      .get("/api/stores/s1/products").set("X-Correlation-Id", bad).expect(200);
    expect(res.body.correlationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers["x-correlation-id"]).toBe(res.body.correlationId);
  });

  it("keeps a valid ID at the 64-character limit", async () => {
    const id = "A1._-".repeat(12) + "abcd"; // 64 chars, every allowed symbol
    const res = await request(app.getHttpServer())
      .get("/api/stores/s1/products").set("X-Correlation-Id", id).expect(200);
    expect(res.body.correlationId).toBe(id);
  });

  it("forwards the webhook body byte for byte", async () => {
    const raw = '{"b":2,  "a" : 1}\n'; // odd spacing: re-serialising would change it
    const res = await request(app.getHttpServer()).post("/api/payments/webhook")
      .set("content-type", "application/json").send(raw).expect(200);
    expect(res.body.body).toBe(raw);
  });

  it("GET / is a public index of the endpoints and docs (the deployment's link must not show an error)", async () => {
    const res = await request(app.getHttpServer()).get("/").expect(200).expect("content-type", /json/);
    expect(res.body.service).toBe("Blinkut Flash Sale API"); // the gateway itself, not a proxied upstream
    expect(res.body.endpoints.map((e: { method: string; path: string }) => `${e.method} ${e.path}`)).toEqual([
      "GET /api/stores/:storeId/products",
      "POST /api/cart/reserve",
      "POST /api/checkout",
      "GET /api/orders/:id",
      "POST /api/payments/webhook",
      "POST /api/eval/setup",
    ]);
    expect(res.body.eval_hooks).toBe(false); // EVAL_HOOKS is unset in this test
    expect(res.body.docs).toEqual(expect.objectContaining({ openapi: "docs/openapi.json", events: "docs/events/" }));
  });

  it("returns 404 for an unknown /api path", async () => {
    await request(app.getHttpServer()).get("/api/nope").expect(404);
  });

  it("returns 504 fast when the upstream is too slow", async () => {
    const started = Date.now();
    await request(app.getHttpServer()).post("/api/cart/slow").set("Authorization", bearer()).expect(504);
    expect(Date.now() - started).toBeLessThan(900);
  });

  it("returns 502 when the upstream is down", async () => {
    const port = (catalog.address() as AddressInfo).port;
    await new Promise((resolve) => catalog.close(resolve));
    await request(app.getHttpServer()).get("/api/stores/s1/products").expect(502);
    await new Promise<void>((resolve) => catalog.listen(port, resolve)); // back up for later tests
  });

  describe("authentication", () => {
    const protectedRoutes = [
      ["post", "/api/cart/reserve"],
      ["post", "/api/checkout"],
      ["get", "/api/orders/o1"],
    ] as const;
    // alg "none": an unsigned token some libraries used to accept.
    const unsigned = [{ alg: "none", typ: "JWT" }, { sub: "u1" }]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".") + ".";
    const badAuth: [string, string | null][] = [
      ["no Authorization header", null],
      ["not a JWT", "Bearer garbage"],
      ["signed with another secret", bearer(token("u1", "wrong-secret"))],
      ["expired (beyond the 30 s clock tolerance)", bearer(token("u1", SECRET, -60))],
      ['alg "none"', `Bearer ${unsigned}`],
      ["not a Bearer scheme", "Basic dTE6cGFzcw=="],
    ];

    describe.each(protectedRoutes)("%s %s", (method, path) => {
      it.each(badAuth)("401 for %s, and the service is never called", async (_case, header) => {
        const req = request(app.getHttpServer())[method](path);
        const res = await (header ? req.set("Authorization", header) : req).expect(401);
        expect(res.headers["www-authenticate"]).toBe("Bearer");
        expect(res.body.service).toBeUndefined();
      });
    });

    it("a valid token reaches the service as X-User-Id; the token itself is not forwarded", async () => {
      const res = await request(app.getHttpServer()).post("/api/cart/reserve")
        .set("Authorization", bearer(token("u42"))).expect(200);
      expect(res.body.userId).toBe("u42");
      expect(res.body.authorization).toBeUndefined();
    });

    it("a client-sent X-User-Id is always replaced or removed", async () => {
      const withToken = await request(app.getHttpServer()).post("/api/cart/reserve")
        .set("Authorization", bearer(token("u42"))).set("X-User-Id", "someone-else").expect(200);
      expect(withToken.body.userId).toBe("u42");

      const publicRoute = await request(app.getHttpServer()).get("/api/stores/s1/products")
        .set("X-User-Id", "someone-else").expect(200);
      expect(publicRoute.body.userId).toBeUndefined();
    });

    it.each([
      ["get", "/api/stores/s1/products"],
      ["post", "/api/payments/webhook"], // authenticated by HMAC signature instead
    ] as const)("%s %s needs no token", async (method, path) => {
      await request(app.getHttpServer())[method](path).expect(200);
    });
  });
});
