import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { createServer, IncomingHttpHeaders, Server } from "http";
import { verify } from "jsonwebtoken";
import { AddressInfo } from "net";
import request from "supertest";
import { AppModule } from "../apps/gateway/src/app.module";
import { mountProxies } from "../apps/gateway/src/proxy";

const SECRET = "test-secret";

// Fake Inventory: records seed calls; echoes reserve calls so we can see X-User-Id.
let seedStatus = 204;
const seedCalls: { body: unknown; headers: IncomingHttpHeaders }[] = [];
function fakeInventory(): Promise<Server> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url === "/internal/eval/seed") {
        seedCalls.push({ body: JSON.parse(body), headers: req.headers });
        res.writeHead(seedStatus).end(seedStatus === 400 ? '{"message":"bad"}' : "");
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ url: req.url, userId: req.headers["x-user-id"] }));
    });
  });
  return new Promise((resolve) => server.listen(0, () => resolve(server)));
}
const url = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;

describe("POST /api/eval/setup (gateway)", () => {
  let app: INestApplication;
  let inventory: Server;
  const setup = (body: object | string) =>
    request(app.getHttpServer()).post("/api/eval/setup").set("X-Correlation-Id", "eval-run-1")
      .set("content-type", "application/json")
      .send(typeof body === "string" ? body : JSON.stringify(body));
  const valid = { store_id: "s1", product_id: "hot", stock: 100, users: 3 };

  beforeAll(async () => {
    inventory = await fakeInventory();
    Object.assign(process.env, {
      REDIS_URL: "redis://127.0.0.1:1", JWT_SECRET: SECRET, EVAL_HOOKS: "true",
      INVENTORY_URL: url(inventory), CATALOG_URL: "http://127.0.0.1:1", CHECKOUT_URL: "http://127.0.0.1:1",
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    mountProxies(app);
    await app.init();
  });
  afterAll(async () => {
    await app.close();
    inventory.close();
  });
  beforeEach(() => {
    seedCalls.length = 0;
    seedStatus = 204;
  });

  it("seeds Inventory and returns N unique users with valid tokens", async () => {
    const res = await setup(valid).expect(200);

    expect(seedCalls).toHaveLength(1);
    expect(seedCalls[0].body).toEqual({ store_id: "s1", product_id: "hot", stock: 100 });
    expect(seedCalls[0].headers["x-correlation-id"]).toBe("eval-run-1");

    const users: { id: string; token: string }[] = res.body.users;
    expect(users).toHaveLength(3);
    expect(new Set(users.map((u) => u.id)).size).toBe(3);
    for (const u of users) {
      const claims = verify(u.token, SECRET, { algorithms: ["HS256"] }) as { sub: string; exp: number };
      expect(claims.sub).toBe(u.id);
      expect(claims.exp - Date.now() / 1000).toBeGreaterThan(3500); // about 1 hour
    }
  });

  it("a returned token works for reserving through the gateway", async () => {
    const { body } = await setup(valid).expect(200);
    const [user] = body.users;
    const res = await request(app.getHttpServer()).post("/api/cart/reserve")
      .set("Authorization", `Bearer ${user.token}`).expect(200);
    expect(res.body.userId).toBe(user.id);
  });

  it("handles the maximum of 10,000 users", async () => {
    const res = await setup({ ...valid, users: 10_000 }).expect(200);
    expect(res.body.users).toHaveLength(10_000);
  });

  it.each([
    ["0 users", { ...valid, users: 0 }],
    ["10,001 users", { ...valid, users: 10_001 }],
    ["fractional users", { ...valid, users: 1.5 }],
    ["negative stock", { ...valid, stock: -1 }],
    ["missing store_id", { product_id: "hot", stock: 1, users: 1 }],
    ["invalid JSON", "{not json"],
  ])("400 for %s, and Inventory is not called", async (_case, body) => {
    await setup(body).expect(400);
    expect(seedCalls).toHaveLength(0);
  });

  it("502 when Inventory fails, and no users are issued", async () => {
    seedStatus = 500;
    const res = await setup(valid).expect(502);
    expect(res.body.users).toBeUndefined();
  });

  it("404 when EVAL_HOOKS is not true", async () => {
    process.env.EVAL_HOOKS = "false";
    try {
      await setup(valid).expect(404);
      expect(seedCalls).toHaveLength(0);
    } finally {
      process.env.EVAL_HOOKS = "true";
    }
  });
});
