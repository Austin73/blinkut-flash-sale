import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { REDIS } from "@app/shared";
import Redis from "ioredis";
import { Pool } from "pg";
import request from "supertest";
import { AppModule } from "../../apps/inventory/src/app.module";
import { OutboxRelay } from "../../apps/inventory/src/outbox/outbox.relay";
import { ProductService } from "../../apps/inventory/src/products/product.service";
import { WaitingRoom, WaitingRoomFull } from "../../apps/inventory/src/reserve/waiting-room";
import { ConfigService } from "@nestjs/config";
import { createTestDatabase, createTestRedis, redisReady, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Flash products admit WAITING_ROOM_RATE reserve attempts/s, first come first served.
describe("waiting room (flash products)", () => {
  let pool: Pool;
  let redis: Redis;
  let app: INestApplication;
  const reserve = (user: string, product = "flash") => request(app.getHttpServer()).post("/api/cart/reserve")
    .set("X-User-Id", user).send({ store_id: "s1", product_id: product, qty: 1 });
  const upsert = async (productId: string, isFlash: boolean) => {
    await app.get(ProductService).upsert(
      { storeId: "s1", productId, name: productId, pricePaise: 100, available: 50, isFlash }, "t");
    await app.get(OutboxRelay).publishOnce(); // the relay keeps Redis's flash markers in step
  };

  beforeAll(async () => {
    pool = await createTestDatabase();
    redis = await createTestRedis();
    Object.assign(process.env, {
      DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, WAITING_ROOM_RATE: "2",
      WAITING_ROOM_BURST: "2", WAITING_ROOM_MAX_HOLD_MS: "0", // these tests: a second's burst, no holding
      SWEEPER_INTERVAL_MS: "0", RELAY_INTERVAL_MS: "0", CONSUMER_INTERVAL_MS: "0",
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await redisReady(app);
  });
  afterAll(async () => {
    await app.get(OutboxRelay).onModuleDestroy();
    await app.close();
    redis.disconnect();
    await pool.end();
  });
  beforeEach(async () => {
    await redis.flushdb();
    await pool.query("TRUNCATE inventory.stock, inventory.reservations, inventory.outbox CASCADE");
    await upsert("flash", true);
    await upsert("plain", false);
  });

  it("non-flash products are not queued", async () => {
    for (const u of ["a", "b", "c", "d", "e"]) await reserve(u, "plain").expect(201);
  });

  it("flash: the first second's worth gets in, the rest get 429 with Retry-After", async () => {
    const res = await Promise.all(["a", "b", "c", "d", "e"].map((u) => reserve(u)));
    const codes = res.map((r) => r.status);
    expect(codes.filter((c) => c === 201)).toHaveLength(2);
    const waiting = res.filter((r) => r.status === 429);
    expect(waiting).toHaveLength(3);
    for (const r of waiting) {
      expect(Number(r.headers["retry-after"])).toBeGreaterThanOrEqual(1);
      expect(r.body).toMatchObject({ error: "waiting_room" });
    }
  });

  it("fair: a retry keeps its place, so an earlier user beats a newcomer", async () => {
    for (const u of ["a", "b"]) await reserve(u).expect(201);
    await reserve("c").expect(429); // ticket 3
    await reserve("d").expect(429); // ticket 4
    await sleep(600); // 2/s: one more admitted (ticket 3)
    await reserve("new").expect(429); // ticket 5, behind c and d
    await reserve("c").expect(201); // same ticket, now admitted
    await reserve("d").expect(429);
  });

  it("idle time does not bank unlimited capacity: at most one second's worth at once", async () => {
    await reserve("early").expect(201); // the queue exists...
    await sleep(1600); // ...then a quiet spell worth 3 admissions
    const codes = (await Promise.all(["a", "b", "c", "d"].map((u) => reserve(u)))).map((r) => r.status);
    expect(codes.filter((c) => c === 201)).toHaveLength(2);
  });

  it("ending the sale (is_flash false) removes the queue", async () => {
    await upsert("flash", false);
    for (const u of ["a", "b", "c", "d"]) await reserve(u).expect(201);
  });

  it("Redis error: fails open", async () => {
    const r = app.get<Redis>(REDIS);
    const spy = jest.spyOn(r, "eval").mockRejectedValue(new Error("down"));
    try {
      for (const u of ["a", "b", "c", "d"]) await reserve(u).expect(201);
    } finally {
      spy.mockRestore();
    }
  });
});

// Short waits are held on the server, so admissions reach Postgres as a smooth
// stream instead of a clump (Retry-After is whole seconds: everyone told "1"
// would come back together).
describe("waiting room smoothing", () => {
  let redis: Redis;
  const room = (env: Record<string, string>) => new WaitingRoom(redis, { get: (k: string) => env[k] } as unknown as ConfigService);
  beforeAll(async () => {
    redis = await createTestRedis();
  });
  beforeEach(async () => {
    await redis.flushdb();
    await redis.set("flash:s1:p", "1");
  });
  afterAll(() => redis.disconnect());

  it("holds short waits and admits at the rate: a clump of 10 becomes a stream", async () => {
    const wr = room({ WAITING_ROOM_RATE: "20", WAITING_ROOM_BURST: "2", WAITING_ROOM_MAX_HOLD_MS: "1000" });
    const t0 = Date.now();
    const done = await Promise.all(Array.from({ length: 10 }, (_, i) => wr.admit("s1", "p", `u${i}`).then(() => Date.now() - t0)));
    done.sort((a, b) => a - b);
    expect(done[1]).toBeLessThan(60); // the burst (2) goes at once
    expect(done[9]).toBeGreaterThanOrEqual(350); // ticket 10: (10 - 2) / 20 per s = 400 ms
    expect(done[9]).toBeLessThan(700);
    expect(done[5]).toBeGreaterThan(done[2]); // spread out, not together
  });

  it("waits longer than the hold limit still get 429 with Retry-After", async () => {
    const wr = room({ WAITING_ROOM_RATE: "20", WAITING_ROOM_BURST: "2", WAITING_ROOM_MAX_HOLD_MS: "200" });
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      wr.admit("s1", "p", `u${i}`).then(() => "in", (e) => (e instanceof WaitingRoomFull ? "429" : "error"))));
    expect(results.filter((r) => r === "in")).toHaveLength(6); // burst 2 + 4 within 200 ms at 20/s
    expect(results.filter((r) => r === "429")).toHaveLength(4);
  });

  it("defaults: burst is 100 ms worth of the rate", async () => {
    const wr = room({ WAITING_ROOM_RATE: "200", WAITING_ROOM_MAX_HOLD_MS: "0" });
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      wr.admit("s1", "p", `u${i}`).then(() => "in", () => "429")));
    expect(results.filter((r) => r === "in")).toHaveLength(20);
  });
});

