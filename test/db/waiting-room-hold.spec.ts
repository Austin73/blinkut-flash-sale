import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import Redis from "ioredis";
import { Pool } from "pg";
import request from "supertest";
import { AppModule } from "../../apps/inventory/src/app.module";
import { OutboxRelay } from "../../apps/inventory/src/outbox/outbox.relay";
import { ProductService } from "../../apps/inventory/src/products/product.service";
import { createTestDatabase, createTestRedis, redisReady, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

// A request held in the waiting room may come out after the product sold out:
// it must re-check the sold-out flag instead of going to Postgres.
describe("waiting room hold + sold-out flag", () => {
  let pool: Pool;
  let redis: Redis;
  let app: INestApplication;
  const reserve = (user: string) => request(app.getHttpServer()).post("/api/cart/reserve")
    .set("X-User-Id", user).send({ store_id: "s1", product_id: "hot", qty: 1 });

  beforeAll(async () => {
    pool = await createTestDatabase();
    redis = await createTestRedis();
    Object.assign(process.env, {
      DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, WAITING_ROOM_RATE: "2", WAITING_ROOM_BURST: "1",
      WAITING_ROOM_MAX_HOLD_MS: "2000", SWEEPER_INTERVAL_MS: "0", RELAY_INTERVAL_MS: "0", CONSUMER_INTERVAL_MS: "0",
    });
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    await app.init();
    await redisReady(app);
    await pool.query("TRUNCATE inventory.stock, inventory.reservations, inventory.outbox CASCADE");
    await app.get(ProductService).upsert({ storeId: "s1", productId: "hot", name: "hot", pricePaise: 100, available: 5, isFlash: true }, "t");
    await app.get(OutboxRelay).publishOnce(); // flash marker
  });
  afterAll(async () => {
    for (const k of ["WAITING_ROOM_RATE", "WAITING_ROOM_BURST", "WAITING_ROOM_MAX_HOLD_MS"]) delete process.env[k];
    await app.get(OutboxRelay).onModuleDestroy();
    await app.close();
    redis.disconnect();
    await pool.end();
  });

  it("a held request re-checks the sold-out flag when admitted: flag set during the hold → 409, Postgres not asked", async () => {
    await pool.query("UPDATE inventory.stock SET available = 5 WHERE product_id = 'hot'");
    const t0 = Date.now();
    const both = Promise.all([reserve("e"), reserve("f")]); // one admitted at once, the other held ~500 ms
    await new Promise((r) => setTimeout(r, 150));
    await redis.set("soldout:s1:hot", "1", "PX", 2000); // sold out while it waits (Postgres still has 4)
    const codes = (await both).map((r) => r.status).sort();
    expect(codes).toEqual([201, 409]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(400); // the 409 really was held first
    const { rows: [s] } = await pool.query("SELECT available FROM inventory.stock WHERE product_id = 'hot'");
    expect(s.available).toBe(4); // only one sale reached Postgres
  });
});
