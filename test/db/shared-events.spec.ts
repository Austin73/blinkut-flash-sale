import { ConfigService } from "@nestjs/config";
import Redis from "ioredis";
import { Pool, PoolClient } from "pg";
import { currentCorrelationId, EventEnvelope, OutboxRelayBase, StreamConsumerBase } from "@app/shared";
import { createTestDatabase, createTestRedis } from "./db";

// The shared relay and consumer must use the names they are given, not
// Inventory's or Catalog's: Checkout, Payment and Notification reuse them.
const noConfig = { get: () => undefined } as unknown as ConfigService;

class CheckoutRelay extends OutboxRelayBase {
  constructor(pool: Pool, redis: Redis) {
    super(pool, redis, noConfig, { schema: "checkout", lockId: 990001 });
  }
}

class NotificationConsumer extends StreamConsumerBase {
  readonly seen: string[] = [];
  readonly correlations: (string | undefined)[] = [];
  constructor(pool: Pool, redis: Redis, startFrom?: "0" | "$") {
    super(pool, redis, noConfig, { schema: "notification", group: "notify-test", producer: "checkout", startFrom });
  }
  protected handles(type: string) {
    return type === "order.confirmed";
  }
  protected async apply(_client: PoolClient, e: EventEnvelope) {
    this.seen.push((e.payload as { order_id: string }).order_id);
    this.correlations.push(currentCorrelationId()); // what any log line written here would carry
  }
}

describe("shared OutboxRelayBase and StreamConsumerBase", () => {
  let pool: Pool;
  let redis: Redis;
  let relay: CheckoutRelay;

  beforeAll(async () => {
    pool = await createTestDatabase();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE checkout.outbox, notification.processed_events");
    redis = await createTestRedis();
    relay = new CheckoutRelay(pool, redis);
  });
  afterEach(async () => {
    await relay.onModuleDestroy(); // gives the advisory lock back
    redis.disconnect();
  });
  afterAll(() => pool.end());

  it("relays checkout.outbox to checkout.events.*, and the consumer dedupes in its own schema", async () => {
    await pool.query(`INSERT INTO checkout.outbox (type, key, correlation_id, payload) VALUES
      ('order.confirmed', 'o1', 'c1', '{"order_id":"o1"}'),
      ('order.created',   'o2', 'c2', '{"order_id":"o2"}')`);

    expect(await relay.publishOnce()).toBe(2);
    expect(await redis.keys("inventory.events.*")).toEqual([]);

    const consumer = new NotificationConsumer(pool, redis);
    expect(await consumer.pollOnce()).toEqual({ applied: 1, skipped: 1 });
    expect(consumer.seen).toEqual(["o1"]);
    expect(consumer.correlations).toEqual(["c1"]); // the event's correlation ID is the log context
    const { rows } = await pool.query("SELECT consumer FROM notification.processed_events");
    expect(rows).toEqual([{ consumer: "notify-test" }]);
  });

  const confirmed = (orderId: string) => pool.query(
    `INSERT INTO checkout.outbox (type, key, correlation_id, payload)
     VALUES ('order.confirmed', $1, 'c', jsonb_build_object('order_id', $1::text))`, [orderId]);

  it("startFrom '$': a new group skips events from before it existed (side-effect consumers)", async () => {
    await confirmed("old");
    await relay.publishOnce();
    const consumer = new NotificationConsumer(pool, redis, "$");
    expect(await consumer.pollOnce()).toEqual({ applied: 0, skipped: 0 }); // creates the group at the end
    await confirmed("new");
    await relay.publishOnce();
    await consumer.pollOnce();
    expect(consumer.seen).toEqual(["new"]);
  });

  it("recreates its group if Redis lost it (NOGROUP), instead of failing until restarted", async () => {
    const consumer = new NotificationConsumer(pool, redis);
    await consumer.pollOnce(); // groups created
    await redis.flushdb(); // Redis lost everything: streams and groups
    await confirmed("after-loss");
    await relay.publishOnce();
    await consumer.pollOnce().catch(() => undefined); // may fail once, noticing the loss
    await consumer.pollOnce();
    expect(consumer.seen).toEqual(["after-loss"]);
  });
});
