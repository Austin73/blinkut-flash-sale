import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import Redis from "ioredis";
import { Pool } from "pg";
import request from "supertest";
import { AppModule } from "../../apps/inventory/src/app.module";
import { OutboxRelay } from "../../apps/inventory/src/outbox/outbox.relay";
import { ExpirySweeper } from "../../apps/inventory/src/reserve/expiry.sweeper";
import { createTestDatabase, createTestRedis, redisReady, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Sold out → a short-lived Redis flag answers 409 without touching Postgres.
describe("sold-out flag", () => {
  let pool: Pool;
  let redis: Redis;
  let app: INestApplication;
  const reserve = (qty: number, user = "u1") => request(app.getHttpServer()).post("/api/cart/reserve")
    .set("X-User-Id", user).send({ store_id: "s1", product_id: "p1", qty });
  const flag = () => redis.pttl("soldout:s1:p1"); // -2 = no flag

  beforeAll(async () => {
    pool = await createTestDatabase();
    redis = await createTestRedis();
    Object.assign(process.env, {
      DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, SOLD_OUT_TTL_MS: "400",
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
    await redis.del("soldout:s1:p1");
    await pool.query("TRUNCATE inventory.stock, inventory.reservations, inventory.outbox CASCADE");
    await pool.query(`INSERT INTO inventory.stock (store_id, product_id, name, available, price_paise)
                      VALUES ('s1', 'p1', 'Diya set', 2, 9900)`);
  });

  it("taking the last units sets the flag; the next reserve is answered from it, not from Postgres", async () => {
    await reserve(2).expect(201);
    expect(await flag()).toBeGreaterThan(0);
    expect(await flag()).toBeLessThanOrEqual(400);
    // Put stock back behind the flag's back: a 409 now can only have come from the flag.
    await pool.query("UPDATE inventory.stock SET available = 5");
    await reserve(1).expect(409);
  });

  it("a 409 at zero stock sets the flag too", async () => {
    await pool.query("UPDATE inventory.stock SET available = 0");
    await reserve(1).expect(409);
    expect(await flag()).toBeGreaterThan(0);
  });

  it("not enough for this qty, but not zero: no flag (smaller requests can still succeed)", async () => {
    await reserve(3).expect(409);
    expect(await flag()).toBe(-2);
    await reserve(1).expect(201);
  });

  it("the flag expires on its own (TTL bounds any stale answer)", async () => {
    await reserve(2).expect(201);
    await pool.query("UPDATE inventory.stock SET available = 1");
    await sleep(450);
    await reserve(1).expect(201);
  });

  it("stock coming back clears it as soon as the relay publishes the stock.changed", async () => {
    await pool.query("UPDATE inventory.stock SET available = 0");
    await pool.query(`INSERT INTO inventory.reservations (user_id, store_id, product_id, qty, price_paise, expires_at)
                      VALUES ('old', 's1', 'p1', 2, 9900, now() - interval '1 second')`);
    await reserve(1).expect(409);
    await app.get(ExpirySweeper).sweepOnce(); // 2 units back, stock.changed in the outbox
    expect(await flag()).toBeGreaterThan(0); // not yet: only after commit + publish
    await app.get(OutboxRelay).publishOnce();
    expect(await flag()).toBe(-2);
    await reserve(1).expect(201);
  });
});
