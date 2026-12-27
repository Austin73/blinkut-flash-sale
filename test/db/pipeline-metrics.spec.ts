import { ConfigService } from "@nestjs/config";
import Redis from "ioredis";
import { Pool, PoolClient } from "pg";
import { EventEnvelope, metrics, OutboxRelayBase, streamName, StreamConsumerBase } from "@app/shared";
import { createTestDatabase, createTestRedis } from "./db";

const noConfig = { get: () => undefined } as unknown as ConfigService;
class Relay extends OutboxRelayBase {
  constructor(pool: Pool, redis: Redis) { super(pool, redis, noConfig, { schema: "checkout", lockId: 990001 }); }
}
class Consumer extends StreamConsumerBase {
  constructor(pool: Pool, redis: Redis) {
    super(pool, redis, noConfig, { schema: "notification", group: "pm-test", producer: "checkout" });
  }
  protected handles(type: string) { return type === "order.confirmed"; }
  protected async apply(_c: PoolClient, _e: EventEnvelope) {}
}

// The value of the metric line with all these labels (label order is not fixed).
async function value(name: string, labels: string[]): Promise<number | undefined> {
  const line = (await metrics.metrics()).split("\n")
    .find((l) => l.startsWith(`${name}{`) && labels.every((x) => l.includes(x)));
  return line === undefined ? undefined : Number(line.split(" ").pop());
}

// Progress gauges, read at scrape time: stalls return no errors, so we watch ages and backlogs.
describe("pipeline metrics", () => {
  let pool: Pool;
  let redis: Redis;
  let relay: Relay;
  beforeAll(async () => {
    pool = await createTestDatabase();
    redis = await createTestRedis();
  });
  afterAll(async () => {
    await relay.onModuleDestroy();
    redis.disconnect();
    await pool.end();
  });

  it("outbox: unpublished rows and the age of the oldest", async () => {
    await pool.query("TRUNCATE checkout.outbox");
    relay = new Relay(pool, redis);
    await pool.query(`INSERT INTO checkout.outbox (type, key, correlation_id, payload, created_at) VALUES
      ('order.created', 'o1', 'c', '{}', now() - interval '10 seconds'),
      ('order.created', 'o2', 'c', '{}', now())`);
    expect(await value("outbox_unpublished", ['schema="checkout"'])).toBe(2);
    expect(await value("outbox_oldest_unpublished_seconds", ['schema="checkout"'])).toBeGreaterThanOrEqual(9);
    await relay.publishOnce();
    expect(await value("outbox_unpublished", ['schema="checkout"'])).toBe(0);
    expect(await value("outbox_oldest_unpublished_seconds", ['schema="checkout"'])).toBe(0);
  });

  it("streams: consumer lag, dead letters, and events handled by type and outcome", async () => {
    await pool.query("TRUNCATE notification.processed_events");
    const consumer = new Consumer(pool, redis);
    await consumer.pollOnce(); // creates the groups
    const event = (type: string) => JSON.stringify({ event_id: crypto.randomUUID(), type, version: 1,
      occurred_at: new Date().toISOString(), correlation_id: "c", key: "k", payload: {} });
    for (const t of ["order.confirmed", "order.confirmed", "order.created"]) {
      await redis.xadd(streamName("checkout", 0), "*", "event", event(t));
    }
    await redis.xadd("pm-test.dlq", "*", "event", "x");
    expect(await value("stream_consumer_lag", ['group="pm-test"'])).toBe(3);
    expect(await value("stream_dlq_length", ['group="pm-test"'])).toBe(1);
    await consumer.pollOnce();
    expect(await value("stream_consumer_lag", ['group="pm-test"'])).toBe(0);
    expect(await value("events_handled_total", ['group="pm-test"', 'type="order.confirmed"', 'outcome="applied"'])).toBe(2);
    expect(await value("events_handled_total", ['group="pm-test"', 'type="order.created"', 'outcome="skipped"'])).toBe(3); // + the 2 order.created the relay test published (this group starts at 0)
  });
});
