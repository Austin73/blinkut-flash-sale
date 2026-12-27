import { ConfigService } from "@nestjs/config";
import Redis from "ioredis";
import { Pool, PoolClient } from "pg";
import { dlqCommand, EventEnvelope, streamName, StreamConsumerBase } from "@app/shared";
import { createTestDatabase, createTestRedis } from "./db";

const config = { get: (k: string) => ({ CONSUMER_MAX_ATTEMPTS: "1", CONSUMER_BACKOFF_MS: "0" } as Record<string, string>)[k] } as unknown as ConfigService;

// A consumer whose effect fails until "fixed" (the deploy that fixes the bug).
class Flaky extends StreamConsumerBase {
  broken = true;
  readonly applied: string[] = [];
  constructor(pool: Pool, redis: Redis) {
    super(pool, redis, config, { schema: "notification", group: "dlq-test", producer: "checkout" });
  }
  protected handles(type: string) { return type === "order.confirmed"; }
  protected async apply(_c: PoolClient, e: EventEnvelope) {
    if (this.broken) throw new Error("bug: cannot handle this yet");
    this.applied.push(e.event_id);
  }
}

describe("dead-letter replay", () => {
  let pool: Pool;
  let redis: Redis;
  let c: Flaky;
  const publish = async (id: string) => redis.xadd(streamName("checkout", 0), "*", "event", JSON.stringify({
    event_id: id, type: "order.confirmed", version: 1, occurred_at: new Date().toISOString(), correlation_id: `corr-${id}`, key: "k", payload: {} }));

  beforeAll(async () => {
    pool = await createTestDatabase();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE notification.processed_events");
    redis = await createTestRedis();
    c = new Flaky(pool, redis);
    await c.pollOnce(); // groups
    await publish("11111111-1111-4111-8111-111111111111");
    await publish("22222222-2222-4222-8222-222222222222");
    // Each fails once → dead-lettered (max attempts 1). A failure pauses the partition
    // until the next poll (per-product order), so poll until both are parked.
    for (let i = 0; i < 5 && (await redis.xlen("dlq-test.dlq")) < 2; i++) await c.pollOnce();
  });
  afterEach(() => redis.disconnect());
  afterAll(() => pool.end());

  it("lists dead letters with the error, the source and the event", async () => {
    const dl = await c.deadLetters();
    expect(dl).toHaveLength(2);
    expect(dl[0]).toMatchObject({ stream: streamName("checkout", 0), attempts: 1, error: "bug: cannot handle this yet",
      event: { event_id: "11111111-1111-4111-8111-111111111111", type: "order.confirmed" } });
    expect(dl[0].dlqId).toEqual(expect.any(String));
  });

  it("after the fix, replay applies them in this group only, recorded for dedupe, and empties the DLQ", async () => {
    c.broken = false;
    const r = await c.replayDeadLetters();
    expect(r.replayed).toHaveLength(2);
    expect(r.failed).toEqual([]);
    expect(c.applied).toHaveLength(2);
    expect(await redis.xlen("dlq-test.dlq")).toBe(0);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM notification.processed_events WHERE consumer = 'dlq-test'");
    expect(rows[0].n).toBe(2);
    expect(await redis.xlen(streamName("checkout", 0))).toBe(2); // nothing re-published to other groups
  });

  it("replays only the ids asked for; one still failing stays, with its error reported", async () => {
    const [first, second] = await c.deadLetters();
    const r = await c.replayDeadLetters({ ids: [first.dlqId] }); // still broken
    expect(r.replayed).toEqual([]);
    expect(r.failed).toEqual([{ dlqId: first.dlqId, error: "bug: cannot handle this yet" }]);
    expect((await c.deadLetters()).map((d) => d.dlqId)).toEqual([first.dlqId, second.dlqId]);
  });

  it("an event already applied another way is skipped by dedupe, and still leaves the DLQ", async () => {
    await pool.query(`INSERT INTO notification.processed_events (consumer, event_id)
                      VALUES ('dlq-test', '11111111-1111-4111-8111-111111111111')`);
    c.broken = false;
    const r = await c.replayDeadLetters();
    expect(r.replayed).toHaveLength(2);
    expect(c.applied).toEqual(["22222222-2222-4222-8222-222222222222"]);
    expect(await redis.xlen("dlq-test.dlq")).toBe(0);
  });

  it("discard removes entries on purpose (e.g. a bad event that can never apply)", async () => {
    const [first] = await c.deadLetters();
    expect(await c.discardDeadLetters([first.dlqId])).toBe(1);
    expect(await c.deadLetters()).toHaveLength(1);
  });

  describe("CLI commands", () => {
    it("list: per group, count and entries (id, type, error)", async () => {
      const r = await dlqCommand([c], ["list"]);
      expect(r.exitCode).toBe(0);
      expect(r.output).toEqual([{ group: "dlq-test", count: 2, entries: [
        expect.objectContaining({ type: "order.confirmed", error: "bug: cannot handle this yet", attempts: 1 }),
        expect.objectContaining({ type: "order.confirmed" })] }]);
    });

    it("replay --all after the fix: exit 0; still failing: exit 1", async () => {
      expect((await dlqCommand([c], ["replay", "dlq-test", "--all"])).exitCode).toBe(1);
      c.broken = false;
      const r = await dlqCommand([c], ["replay", "dlq-test", "--all"]);
      expect(r).toMatchObject({ exitCode: 0, output: { replayed: [expect.any(String), expect.any(String)], failed: [] } });
    });

    it("usage errors: unknown group, replay without ids or --all, discard without ids", async () => {
      expect((await dlqCommand([c], ["replay", "nope", "--all"])).exitCode).toBe(2);
      expect((await dlqCommand([c], ["replay", "dlq-test"])).exitCode).toBe(2);
      expect((await dlqCommand([c], ["discard", "dlq-test"])).exitCode).toBe(2);
      expect(await redis.xlen("dlq-test.dlq")).toBe(2);
    });
  });
});
