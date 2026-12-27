import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import Redis from "ioredis";
import { Pool } from "pg";
import request from "supertest";
import { partitionOf, REDIS, streamName } from "@app/shared";
import { AppModule } from "../../apps/catalog/src/app.module";
import { StreamConsumer } from "../../apps/catalog/src/consumer/stream.consumer";
import { createTestDatabase, createTestRedis, redisReady, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

// Product lists are cached in Redis; the consumer invalidates after each commit.
describe("catalog cache", () => {
  let pool: Pool;
  let redis: Redis;
  let app: INestApplication;
  const list = () => request(app.getHttpServer()).get("/api/stores/s1/products").expect(200);
  const stockEvent = async (available: number, version: number) => {
    const e = { event_id: randomUUID(), type: "stock.changed", version: 1, occurred_at: new Date().toISOString(),
      correlation_id: "c", key: "s1:p1", payload: { store_id: "s1", product_id: "p1", available, stock_version: version } };
    await redis.xadd(streamName("inventory", partitionOf(e.key)), "*", "event", JSON.stringify(e));
  };

  beforeAll(async () => {
    pool = await createTestDatabase();
    redis = await createTestRedis();
    Object.assign(process.env, {
      DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, CONSUMER_INTERVAL_MS: "0",
      CONSUMER_NAME: "catalog-cache-test", CATALOG_CACHE_TTL_MS: "60000", // long: prove invalidation, not expiry
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await redisReady(app);
    await app.get(StreamConsumer).pollOnce(); // create the groups
  });
  afterAll(async () => {
    delete process.env.CATALOG_CACHE_TTL_MS;
    await app.close();
    redis.disconnect();
    await pool.end();
  });
  beforeEach(async () => {
    await redis.del("catalog:s1");
    await pool.query("TRUNCATE catalog.products, catalog.processed_events");
    await pool.query(`INSERT INTO catalog.products (store_id, product_id, name, price_paise, available, stock_version)
                      VALUES ('s1', 'p1', 'Diya set', 9900, 50, 1)`);
  });

  it("a second read is served from the cache (a direct DB change is not seen), with a TTL", async () => {
    expect((await list()).body[0].available).toBe(50);
    await pool.query("UPDATE catalog.products SET available = 7");
    expect((await list()).body[0].available).toBe(50);
    const ttl = await redis.pttl("catalog:s1");
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60000);
  });

  it("the consumer invalidates after applying an event: the next read is fresh", async () => {
    await list();
    await stockEvent(12, 2);
    await app.get(StreamConsumer).pollOnce();
    expect((await list()).body[0].available).toBe(12);
  });

  it("an unknown store is cached too (empty list), and still correct", async () => {
    await request(app.getHttpServer()).get("/api/stores/nowhere/products").expect(200, []);
    await request(app.getHttpServer()).get("/api/stores/nowhere/products").expect(200, []);
  });

  it("Redis failing: served from Postgres", async () => {
    const r = app.get<Redis>(REDIS);
    const spy = jest.spyOn(r, "get").mockRejectedValue(new Error("down"));
    try {
      await pool.query("UPDATE catalog.products SET available = 3");
      expect((await list()).body).toEqual([
        { product_id: "p1", name: "Diya set", price_paise: 9900, is_flash: false, available: 3 },
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});
