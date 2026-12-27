import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import Redis from "ioredis";
import { Pool } from "pg";
import { partitionOf, streamName } from "@app/shared";
import { AppModule } from "../../apps/inventory/src/app.module";
import { OutboxRelay } from "../../apps/inventory/src/outbox/outbox.relay";
import { createTestDatabase, createTestRedis, TEST_DATABASE_URL, TEST_REDIS_URL, redisReady } from "./db";

describe("inventory outbox relay", () => {
  let pool: Pool;
  let redis: Redis;
  const apps: INestApplication[] = [];

  async function startInventory(): Promise<OutboxRelay> {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    await redisReady(app);
    apps.push(app);
    return app.get(OutboxRelay);
  }

  beforeAll(async () => {
    pool = await createTestDatabase();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.SWEEPER_INTERVAL_MS = "0";
    process.env.RELAY_INTERVAL_MS = "0"; // timer off: tests call publishOnce()
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE inventory.outbox");
    redis = await createTestRedis();
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
    redis.disconnect();
  });
  afterAll(() => pool.end());

  const addEvents = (key: string, n: number) => pool.query(
    `INSERT INTO inventory.outbox (type, key, correlation_id, payload)
     SELECT 'stock.changed', $1, 'corr-' || i, jsonb_build_object('stock_version', i)
       FROM generate_series(1, $2) AS i`, [key, n]);
  // Every envelope on the stream that owns this key, in stream order.
  const streamFor = async (key: string) =>
    (await redis.xrange(streamName("inventory", partitionOf(key)), "-", "+"))
      .map(([, fields]) => JSON.parse(fields[1]))
      .filter((e) => e.key === key);
  const unpublished = async () => Number((await pool.query(
    "SELECT count(*) FROM inventory.outbox WHERE published_at IS NULL")).rows[0].count);

  it("publishes each key's events, in order and with the full envelope, to its partition", async () => {
    const relay = await startInventory();
    await addEvents("s1:p1", 3);
    await addEvents("s2:p9", 1);

    expect(await relay.publishOnce()).toBe(4);

    const p1 = await streamFor("s1:p1");
    expect(p1.map((e) => e.payload.stock_version)).toEqual([1, 2, 3]);
    expect(p1[0]).toEqual({
      event_id: expect.stringMatching(/^[0-9a-f-]{36}$/), type: "stock.changed", version: 1,
      occurred_at: expect.any(String), correlation_id: "corr-1", key: "s1:p1",
      payload: { stock_version: 1 },
    });
    expect(await streamFor("s2:p9")).toHaveLength(1);
    expect(await unpublished()).toBe(0);
    expect(await relay.publishOnce()).toBe(0); // nothing left
  });

  it("crash after XADD but before marking: the event is published again (at least once)", async () => {
    const relay = await startInventory();
    await addEvents("s1:p1", 1);
    jest.spyOn(relay as any, "markPublished").mockRejectedValueOnce(new Error("crash"));

    await expect(relay.publishOnce()).rejects.toThrow("crash");
    expect(await unpublished()).toBe(1); // Redis has it, Postgres does not know

    await relay.publishOnce();
    const events = await streamFor("s1:p1");
    expect(events).toHaveLength(2);
    expect(events[0].event_id).toBe(events[1].event_id); // same event twice: consumers must dedupe
    expect(await unpublished()).toBe(0);
  });

  it("only the instance holding the advisory lock publishes; a standby takes over when it stops", async () => {
    const [a, b] = [await startInventory(), await startInventory()];
    await addEvents("s1:p1", 2);
    expect(await a.publishOnce()).toBe(2); // a becomes the leader
    await addEvents("s1:p1", 1);
    expect(await b.publishOnce()).toBe(0); // b is a standby: publishes nothing

    await apps[0].close(); // leader stops: its session ends, the lock is released
    apps.shift();
    expect(await b.publishOnce()).toBe(1);
    expect((await streamFor("s1:p1")).map((e) => e.payload.stock_version)).toEqual([1, 2, 1]);
  });
});
