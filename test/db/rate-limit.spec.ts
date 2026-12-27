import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { createServer, Server } from "http";
import { sign } from "jsonwebtoken";
import { AddressInfo } from "net";
import request from "supertest";
import { AppModule } from "../../apps/gateway/src/app.module";
import { mountProxies } from "../../apps/gateway/src/proxy";
import { createTestRedis, redisReady, TEST_REDIS_URL } from "./db";

const SECRET = "test-secret";
const bearer = (sub: string) => `Bearer ${sign({ sub }, SECRET, { algorithm: "HS256", expiresIn: "1h" })}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Upstream that counts how often it was reached.
let reached = 0;
function upstream(): Promise<Server> {
  const s = createServer((req, res) => {
    reached++;
    req.resume().on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
  });
  return new Promise((resolve) => s.listen(0, () => resolve(s)));
}

// Per-user token bucket at the gateway: rate 10/s, burst 3 here.
describe("gateway rate limiting", () => {
  let service: Server;
  const apps: INestApplication[] = [];

  async function startGateway(redisUrl: string) {
    const url = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
    Object.assign(process.env, {
      REDIS_URL: redisUrl, JWT_SECRET: SECRET, CATALOG_URL: url, INVENTORY_URL: url, CHECKOUT_URL: url,
      RATE_LIMIT_PER_SEC: "10", RATE_LIMIT_BURST: "3",
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app = moduleRef.createNestApplication({ bodyParser: false });
    mountProxies(app);
    await app.init();
    apps.push(app);
    return app;
  }
  const reserve = (app: INestApplication, user: string) =>
    request(app.getHttpServer()).post("/api/cart/reserve").set("Authorization", bearer(user)).send({});

  beforeAll(async () => {
    service = await upstream();
  });
  beforeEach(async () => {
    (await createTestRedis()).disconnect(); // empty buckets
    reached = 0;
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(() => service.close());

  it("allows the burst, then 429 with Retry-After; the service is not reached", async () => {
    const app = await startGateway(TEST_REDIS_URL);
    await redisReady(app);
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await reserve(app, "u1")).status);
    expect(codes).toEqual([200, 200, 200, 429]);
    expect(reached).toBe(3);
    const limited = await reserve(app, "u1").expect(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(limited.body).toEqual({ error: "rate_limited" });
  });

  it("buckets are per user, and refill over time", async () => {
    const app = await startGateway(TEST_REDIS_URL);
    await redisReady(app);
    for (let i = 0; i < 3; i++) await reserve(app, "u1").expect(200);
    await reserve(app, "u1").expect(429);
    await reserve(app, "u2").expect(200); // someone else is unaffected
    await sleep(150); // 10/s: at least one token back
    await reserve(app, "u1").expect(200);
  });

  it("20 parallel requests from one user: exactly the burst gets through (atomic in Redis)", async () => {
    const app = await startGateway(TEST_REDIS_URL);
    await redisReady(app);
    const codes = (await Promise.all(Array.from({ length: 20 }, () => reserve(app, "u3")))).map((r) => r.status);
    expect(codes.filter((c) => c === 200)).toHaveLength(3);
    expect(codes.filter((c) => c === 429)).toHaveLength(17);
  });

  it("public routes are not limited", async () => {
    const app = await startGateway(TEST_REDIS_URL);
    await redisReady(app);
    for (let i = 0; i < 6; i++) await request(app.getHttpServer()).get("/api/stores/s1/products").expect(200);
  });

  it("Redis down: fails open, requests still go through", async () => {
    const app = await startGateway("redis://127.0.0.1:1");
    for (let i = 0; i < 5; i++) await reserve(app, "u1").expect(200);
  });
});
