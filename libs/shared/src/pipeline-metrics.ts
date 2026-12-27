import { Counter, Gauge } from "prom-client";
import type Redis from "ioredis";
import type { Pool } from "pg";
import { metrics, shared } from "./metrics";

// Relays and consumers register here (latest per schema / group wins); the gauges
// read their state when Prometheus scrapes. Stalls return no errors, so we watch
// progress: backlog sizes and the age of the oldest unpublished event.
const relays = new Map<string, Pool>();
const consumers = new Map<string, { redis: Redis; streams: string[] }>();

export function registerRelay(schema: string, pool: Pool) {
  relays.set(schema, pool);
}
export function registerConsumer(group: string, redis: Redis, streams: string[]) {
  consumers.set(group, { redis, streams });
}

export const eventsHandled = new Counter({
  name: "events_handled_total",
  help: "Stream events by consumer group, type and outcome (applied, skipped, dead_lettered)",
  labelNames: ["group", "type", "outcome"],
  registers: [metrics],
});

const outboxSnapshot = shared(async () => {
  const out: { schema: string; n: number; age: number }[] = [];
  for (const [schema, pool] of relays) {
    const r = await pool.query(
      `SELECT count(*)::int AS n, coalesce(extract(epoch FROM now() - min(created_at)), 0)::float AS age
         FROM ${schema}.outbox WHERE published_at IS NULL`).catch(() => null);
    if (r) out.push({ schema, ...r.rows[0] }); // DB down: report nothing rather than fail the scrape
  }
  return out;
});

new Gauge({
  name: "outbox_unpublished", help: "Outbox rows not yet published", labelNames: ["schema"], registers: [metrics],
  async collect() {
    this.reset();
    for (const r of await outboxSnapshot()) this.set({ schema: r.schema }, r.n);
  },
});
new Gauge({
  name: "outbox_oldest_unpublished_seconds",
  help: "Age of the oldest unpublished outbox row (0 when empty): a stuck relay shows here first",
  labelNames: ["schema"], registers: [metrics],
  async collect() {
    this.reset();
    for (const r of await outboxSnapshot()) this.set({ schema: r.schema }, r.age);
  },
});

const streamSnapshot = shared(async () => {
  const out: { group: string; lag: number; dlq: number }[] = [];
  for (const [group, { redis, streams }] of consumers) {
    try {
      let lag = 0;
      for (const stream of streams) {
        const groups = (await redis.xinfo("GROUPS", stream).catch(() => [])) as unknown[][];
        for (const g of groups) {
          const info = Object.fromEntries(Array.from({ length: g.length / 2 }, (_, i) => [g[2 * i], g[2 * i + 1]]));
          if (info.name === group) lag += Number(info.lag ?? 0);
        }
      }
      out.push({ group, lag, dlq: await redis.xlen(`${group}.dlq`) });
    } catch {
      // Redis down: skip this group
    }
  }
  return out;
});

new Gauge({
  name: "stream_consumer_lag", help: "Events not yet delivered to the consumer group, summed over partitions",
  labelNames: ["group"], registers: [metrics],
  async collect() {
    this.reset();
    for (const r of await streamSnapshot()) this.set({ group: r.group }, r.lag);
  },
});
new Gauge({
  name: "stream_dlq_length", help: "Entries in a consumer group's dead-letter stream",
  labelNames: ["group"], registers: [metrics],
  async collect() {
    this.reset();
    for (const r of await streamSnapshot()) this.set({ group: r.group }, r.dlq);
  },
});
