import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import Redis from "ioredis";
import { Pool } from "pg";
import { EventEnvelope, partitionOf, PARTITIONS, PG_POOL, streamName } from "@app/shared";
import { AppModule } from "../../apps/catalog/src/app.module";
import { StreamConsumer } from "../../apps/catalog/src/consumer/stream.consumer";
import { createTestDatabase, createTestRedis, TEST_DATABASE_URL, TEST_REDIS_URL, redisReady } from "./db";

describe("catalog stream consumer", () => {
  let pool: Pool;
  let redis: Redis;
  const apps: INestApplication[] = [];

  async function startCatalog(): Promise<StreamConsumer> {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    await redisReady(app);
    apps.push(app);
    return app.get(StreamConsumer);
  }
  function catalogPool(): Pool {
    return apps[apps.length - 1].get<Pool>(PG_POOL);
  }

  beforeAll(async () => {
    pool = await createTestDatabase();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.CONSUMER_INTERVAL_MS = "0"; // timer off: tests call pollOnce()
    process.env.CONSUMER_NAME = "catalog-test";
    process.env.CONSUMER_MAX_ATTEMPTS = "5";
    process.env.CONSUMER_BACKOFF_MS = "0"; // retry on every poll, so tests need no sleeps
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE catalog.products, catalog.processed_events");
    redis = await createTestRedis();
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
    redis.disconnect();
  });
  afterAll(() => pool.end());

  // What the inventory relay would put on the stream.
  function event(type: string, key: string, payload: object): EventEnvelope {
    return { event_id: randomUUID(), type, version: 1, occurred_at: new Date().toISOString(),
      correlation_id: "corr-1", key, payload: payload as Record<string, unknown> };
  }
  const product = (store: string, id: string, name = "Diya set", price = 9900, extra: object = {}) =>
    event("product.upserted", `${store}:${id}`, { store_id: store, product_id: id, name, price_paise: price, ...extra });
  const stock = (store: string, id: string, available: number, version: number) =>
    event("stock.changed", `${store}:${id}`, { store_id: store, product_id: id, available, stock_version: version });
  const publish = async (...events: EventEnvelope[]) => {
    for (const e of events) {
      await redis.xadd(streamName("inventory", partitionOf(e.key)), "*", "event", JSON.stringify(e));
    }
  };
  const row = async (id = "p1") => (await pool.query(
    `SELECT name, price_paise, available, stock_version FROM catalog.products
      WHERE store_id = 's1' AND product_id = $1`, [id])).rows[0];
  const pending = async () => {
    let total = 0;
    for (let p = 0; p < PARTITIONS; p++) {
      const [count] = (await redis.xpending(streamName("inventory", p), "catalog")) as [number];
      total += Number(count);
    }
    return total;
  };

  it("builds the read model: product first, then its stock; everything acknowledged", async () => {
    const consumer = await startCatalog();
    await publish(product("s1", "p1"), stock("s1", "p1", 50, 1),
      event("reservation.expired", "s1:p1", { reservation_id: "r1" })); // not for Catalog

    expect(await consumer.pollOnce()).toEqual({ applied: 2, skipped: 1 });
    expect(await row()).toEqual({ name: "Diya set", price_paise: "9900", available: 50, stock_version: "1" });
    expect(await pending()).toBe(0);
  });

  it("applies a duplicate event only once", async () => {
    const consumer = await startCatalog();
    const e = stock("s1", "p1", 7, 2);
    await publish(product("s1", "p1"), e, e); // same event_id twice: what the relay does after a crash

    expect(await consumer.pollOnce()).toEqual({ applied: 2, skipped: 1 });
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM catalog.processed_events");
    expect(rows[0].n).toBe(2);
  });

  it("ignores a stale stock event (older version arriving late)", async () => {
    const consumer = await startCatalog();
    await publish(product("s1", "p1"), stock("s1", "p1", 3, 5), stock("s1", "p1", 9, 4));
    await consumer.pollOnce();
    expect(await row()).toMatchObject({ available: 3, stock_version: "5" });
  });

  it("reads every partition", async () => {
    const consumer = await startCatalog();
    // Find one product id per partition.
    const ids: string[] = [];
    for (let i = 0; ids.length < PARTITIONS; i++) {
      if (partitionOf(`s1:x${i}`) === ids.length) ids.push(`x${i}`);
    }
    await publish(...ids.flatMap((id) => [product("s1", id), stock("s1", id, 1, 1)]));
    await consumer.pollOnce();
    for (const id of ids) expect(await row(id)).toMatchObject({ available: 1 });
  });

  it("crash after COMMIT but before XACK: redelivered on restart, not applied twice", async () => {
    const first = await startCatalog();
    await publish(product("s1", "p1"), stock("s1", "p1", 4, 1));
    jest.spyOn(first as any, "ack").mockRejectedValueOnce(new Error("crash"));

    await first.pollOnce(); // the failure is contained to its stream, not thrown
    expect(await pending()).toBeGreaterThan(0); // Postgres has it, Redis thinks it is unhandled

    await apps.shift()!.close();
    const restarted = await startCatalog(); // same CONSUMER_NAME: finds its own pending messages
    const result = await restarted.pollOnce();
    expect(result.skipped).toBeGreaterThan(0); // recognised as already processed
    expect(await pending()).toBe(0);
    expect(await row()).toMatchObject({ available: 4, stock_version: "1" });
  });

  describe("poison messages", () => {
    const dlq = async () => (await redis.xrange("catalog.dlq", "-", "+")).map(([, f]) => {
      const fields: Record<string, string> = {};
      for (let i = 0; i < f.length; i += 2) fields[f[i]] = f[i + 1];
      return fields;
    });
    // A product on a partition read *after* s1:p1's, so a blocked poll would never reach it.
    const otherId = () => {
      for (let i = 0; ; i++) if (partitionOf(`s1:o${i}`) > partitionOf("s1:p1")) return `o${i}`;
    };

    it("after 5 failed attempts it moves to catalog.dlq with the error, and the stream moves on", async () => {
      const consumer = await startCatalog();
      const poison = stock("s1", "p1", 5, 1); // stock for a product Catalog will never hear of
      await publish(poison);
      for (let i = 0; i < 4; i++) await consumer.pollOnce();
      expect(await dlq()).toHaveLength(0); // still retrying

      await consumer.pollOnce(); // 5th failure
      const [dead] = await dlq();
      expect(dead).toMatchObject({ stream: streamName("inventory", partitionOf("s1:p1")),
        attempts: "5", error: expect.stringContaining("before product.upserted") });
      expect(JSON.parse(dead.event).event_id).toBe(poison.event_id);
      expect(await pending()).toBe(0);

      await publish(product("s1", "p1"), stock("s1", "p1", 8, 2)); // same stream flows again
      await consumer.pollOnce();
      expect(await row()).toMatchObject({ available: 8 });
    });

    it("a poison message on one stream does not block the other streams", async () => {
      const consumer = await startCatalog();
      expect(partitionOf("s1:p1")).toBeLessThan(PARTITIONS - 1); // otherwise no later partition exists
      const other = otherId();
      await publish(stock("s1", "p1", 5, 1), product("s1", other), stock("s1", other, 3, 1));
      await consumer.pollOnce();
      expect(await row(other)).toMatchObject({ available: 3 });
    });

    it("a message that fails twice and then succeeds is applied, not dead-lettered", async () => {
      const consumer = await startCatalog();
      await publish(stock("s1", "p1", 6, 1));
      await consumer.pollOnce();
      await consumer.pollOnce();
      await pool.query(`INSERT INTO catalog.products (store_id, product_id, name, price_paise)
                        VALUES ('s1', 'p1', 'Diya set', 9900)`); // the missing product turns up
      await consumer.pollOnce();
      expect(await row()).toMatchObject({ available: 6, stock_version: "1" });
      expect(await dlq()).toHaveLength(0);
    });

    it("infrastructure failures (database unreachable) never count towards the limit", async () => {
      const consumer = await startCatalog();
      await publish(product("s1", "p1"));
      const down = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
      const spy = jest.spyOn(catalogPool(), "connect").mockRejectedValue(down as never);
      for (let i = 0; i < 8; i++) await consumer.pollOnce(); // well past 5
      spy.mockRestore();

      await consumer.pollOnce(); // database is back
      expect(await row()).toMatchObject({ name: "Diya set" });
      expect(await dlq()).toHaveLength(0);
    });
  });

  it("applies is_flash from product.upserted; an older event without the field means false", async () => {
    const consumer = await startCatalog();
    await publish(product("s1", "p1", "Diya set", 9900, { is_flash: true }), product("s1", "p2"));
    await consumer.pollOnce();
    const flash = async (id: string) => (await pool.query(
      "SELECT is_flash FROM catalog.products WHERE store_id = 's1' AND product_id = $1", [id])).rows[0].is_flash;
    expect(await flash("p1")).toBe(true);
    expect(await flash("p2")).toBe(false);
    await publish(product("s1", "p1", "Diya set", 9900, { is_flash: false }));
    await consumer.pollOnce();
    expect(await flash("p1")).toBe(false);
  });
});
