import { withCorrelation } from "./logging";
import { eventsHandled, registerConsumer } from "./pipeline-metrics";
import {
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import Redis from "ioredis";
import { Pool, PoolClient } from "pg";
import { EventEnvelope, PARTITIONS, streamName } from "./events";

export interface StreamConsumerOptions {
  schema: string; // dedupe table: <schema>.processed_events
  group: string; // consumer group; dead letters go to <group>.dlq
  producer: string; // reads <producer>.events.0..PARTITIONS-1
  // Where a NEW group starts. "0" (default): replay everything, for consumers that
  // build state (Catalog). "$": only events from now on, for side effects
  // (notifications), so deploying one never acts on old history.
  startFrom?: "0" | "$";
}
export type Outcome = "applied" | "skipped";
type StreamReply =
  | [stream: string, entries: [id: string, fields: string[] | null][]][]
  | null;

// Reads another service's event streams. Delivery is at least once, so every
// event is applied in one transaction with a processed_events row (duplicates
// are skipped). Subclasses say which types they handle and how to apply them.
export abstract class StreamConsumerBase
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(this.constructor.name);
  private readonly streams: string[];
  private readonly name: string;
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly maxAttempts: number;
  private readonly backoffMs: number;
  // Per-message failure counts and per-stream retry times. In memory: after a
  // restart a poison message gets up to maxAttempts more tries, which is harmless.
  private readonly attempts = new Map<string, number>();
  private readonly retryAt = new Map<string, number>();
  private groupsReady = false;
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly pool: Pool,
    private readonly redis: Redis,
    config: ConfigService,
    private readonly opts: StreamConsumerOptions,
  ) {
    this.streams = Array.from({ length: PARTITIONS }, (_, p) =>
      streamName(opts.producer, p),
    );
    // Stable across restarts, so a restarted instance finds the messages it left pending.
    this.name = config.get("CONSUMER_NAME") ?? `${opts.group}-0`;
    this.intervalMs = Number(config.get("CONSUMER_INTERVAL_MS") ?? 100);
    this.batchSize = Number(config.get("CONSUMER_BATCH_SIZE") ?? 100);
    this.maxAttempts = Number(config.get("CONSUMER_MAX_ATTEMPTS") ?? 5);
    this.backoffMs = Number(config.get("CONSUMER_BACKOFF_MS") ?? 100);
    registerConsumer(opts.group, redis, this.streams);
  }

  onApplicationBootstrap() {
    if (this.intervalMs <= 0) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.pollOnce();
    } catch (err) {
      this.logger.warn(`poll failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  // Each stream (partition) is independent: a failure stops only its own stream,
  // so ordering is kept per partition and one bad product never stalls the rest.
  // Non-blocking reads: XREADGROUP BLOCK would stall the shared Redis connection.
  async pollOnce(): Promise<Record<Outcome, number>> {
    await this.ensureGroups();
    const totals: Record<Outcome, number> = { applied: 0, skipped: 0 };
    try {
      for (const stream of this.streams) {
        if (Date.now() < (this.retryAt.get(stream) ?? 0)) continue; // backing off
        await this.pollStream(stream, totals);
      }
    } catch (err) {
      // Redis lost the stream or group (data loss, flush): recreate on the next poll
      // instead of failing until the process restarts.
      if ((err as Error).message?.includes("NOGROUP")) this.groupsReady = false;
      throw err;
    }
    return totals;
  }

  // Own pending messages first ("0", oldest first), then new ones (">").
  private async pollStream(stream: string, totals: Record<Outcome, number>) {
    for (const from of ["0", ">"]) {
      const reply = (await this.redis.xreadgroup(
        "GROUP",
        this.opts.group,
        this.name,
        "COUNT",
        this.batchSize,
        "STREAMS",
        stream,
        from,
      )) as StreamReply;
      for (const [id, fields] of reply?.[0]?.[1] ?? []) {
        try {
          // fields is null if the stream was trimmed past a pending entry.
          const event = fields ? (JSON.parse(fields[1]) as EventEnvelope) : null;
          const outcome = event ? await this.handleInContext(event) : "skipped";
          await this.ack(stream, id); // only after COMMIT
          totals[outcome]++;
          eventsHandled.inc({ group: this.opts.group, type: event?.type ?? "trimmed", outcome });

          this.attempts.delete(id);
        } catch (err) {
          await this.failed(
            stream,
            id,
            fields,
            err as Error & { code?: string },
          );
          return; // nothing behind a failed event may overtake it
        }
      }
    }
  }

  private async failed(
    stream: string,
    id: string,
    fields: string[] | null,
    err: Error & { code?: string },
  ) {
    const tries = isInfrastructure(err)
      ? (this.attempts.get(id) ?? 0)
      : (this.attempts.get(id) ?? 0) + 1;
    this.attempts.set(id, tries);
    if (tries >= this.maxAttempts) {
      // Park it with its reason, then let the stream move on. Nothing is lost.
      await this.redis.xadd(
        `${this.opts.group}.dlq`,
        "*",
        "stream",
        stream,
        "id",
        id,
        "attempts",
        String(tries),
        "error",
        err.message,
        "event",
        fields?.[1] ?? "",
      );
      await this.ack(stream, id);
      this.attempts.delete(id);
      this.retryAt.delete(stream);
      eventsHandled.inc({ group: this.opts.group, type: typeOf(fields), outcome: "dead_lettered" });
      this.logger.error(
        `dead-lettered ${stream} ${id} after ${tries} attempts: ${err.message}`,
      );
      return;
    }
    // Exponential backoff per stream: 1x, 2x, 4x ... capped at 5 s.
    const delay = Math.min(this.backoffMs * 2 ** Math.max(tries - 1, 0), 5000);
    this.retryAt.set(stream, Date.now() + delay);
    this.logger.warn(
      `${stream} ${id} failed (attempt ${tries}/${this.maxAttempts}): ${err.message}`,
    );
  }

  private ack(stream: string, id: string) {
    return this.redis.xack(stream, this.opts.group, id);
  }

  // Groups start at 0 so a new Catalog reads the stream from the beginning.
  private async ensureGroups() {
    if (this.groupsReady) return;
    for (const stream of this.streams) {
      await this.redis
        .xgroup("CREATE", stream, this.opts.group, this.opts.startFrom ?? "0", "MKSTREAM")
        .catch((err: Error) => {
          if (!err.message.includes("BUSYGROUP")) throw err; // already exists: fine
        });
    }
    this.groupsReady = true;
  }

  // Default: dedupe and apply in one DB transaction. A consumer whose effect is
  // an HTTP call overrides this instead: no network call inside a transaction,
  // and it relies on the callee being idempotent rather than on processed_events.
  get group(): string {
    return this.opts.group;
  }

  // --- Dead letters (G2): inspect, replay after a fix, or discard on purpose. ---

  async deadLetters(limit = 100): Promise<DeadLetter[]> {
    const entries = (await this.redis.xrange(`${this.opts.group}.dlq`, "-", "+", "COUNT", limit)) as [string, string[]][];
    return entries.map(([dlqId, f]) => {
      const m = Object.fromEntries(Array.from({ length: f.length / 2 }, (_, i) => [f[2 * i], f[2 * i + 1]]));
      let event: EventEnvelope | string = m.event;
      try { event = JSON.parse(m.event); } catch { /* keep the raw text */ }
      return { dlqId, stream: m.stream, id: m.id, attempts: Number(m.attempts), error: m.error, event };
    });
  }

  // Replays into this group only, through handle() (so dedupe applies), not by
  // re-publishing: the main stream would deliver it to every group again.
  // Applied or already-applied entries leave the DLQ; failing ones stay.
  async replayDeadLetters(opts: { ids?: string[] } = {}): Promise<{ replayed: string[]; failed: { dlqId: string; error: string }[] }> {
    const replayed: string[] = [];
    const failed: { dlqId: string; error: string }[] = [];
    for (const d of await this.deadLetters(10_000)) {
      if (opts.ids && !opts.ids.includes(d.dlqId)) continue;
      try {
        if (typeof d.event === "string") throw new Error("event is not valid JSON: discard it instead");
        const outcome = await this.handleInContext(d.event);
        await this.redis.xdel(`${this.opts.group}.dlq`, d.dlqId);
        eventsHandled.inc({ group: this.opts.group, type: d.event.type, outcome: `replayed_${outcome}` });
        this.logger.log(`replayed dead letter ${d.dlqId} (${d.event.type}): ${outcome}`);
        replayed.push(d.dlqId);
      } catch (err) {
        failed.push({ dlqId: d.dlqId, error: (err as Error).message });
      }
    }
    return { replayed, failed };
  }

  async discardDeadLetters(ids: string[]): Promise<number> {
    if (!ids.length) return 0;
    const n = await this.redis.xdel(`${this.opts.group}.dlq`, ...ids);
    this.logger.warn(`discarded ${n} dead letters: ${ids.join(", ")}`);
    return n;
  }

  // Log lines written while handling an event carry its correlation ID.
  private handleInContext(e: EventEnvelope): Promise<Outcome> {
    return withCorrelation(e.correlation_id, () => this.handle(e));
  }

  protected async handle(e: EventEnvelope): Promise<Outcome> {
    if (!this.handles(e.type)) return "skipped";
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const fresh = await client.query(
        `INSERT INTO ${this.opts.schema}.processed_events (consumer, event_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING`,
        [this.opts.group, e.event_id],
      );
      if (fresh.rowCount === 0) {
        await client.query("COMMIT");
        return "skipped"; // seen before: the effect is already committed
      }
      await this.apply(client, e);
      await client.query("COMMIT");
      return "applied";
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  // Which event types this consumer acts on; others are acked and skipped.
  protected abstract handles(type: string): boolean;
  // The effect, inside the same transaction as the processed_events row.
  protected abstract apply(client: PoolClient, e: EventEnvelope): Promise<void>;
}

// The dependency was unreachable, not the event's fault: retry without counting.
function isInfrastructure(err: { code?: string; message: string }): boolean {
  const code = err.code ?? "";
  return (
    code.startsWith("08") ||
    code.startsWith("57P") ||
    code.startsWith("53") ||
    ["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "ETIMEDOUT"].includes(code) ||
    /timeout exceeded when trying to connect|Connection terminated|Stream isn't writeable/i.test(
      err.message,
    )
  );
}

function typeOf(fields: string[] | null): string {
  try {
    return String(JSON.parse(fields?.[1] ?? "").type ?? "unknown");
  } catch {
    return "unparseable";
  }
}

export interface DeadLetter {
  dlqId: string;
  stream: string;
  id: string;
  attempts: number;
  error: string;
  event: EventEnvelope | string; // raw text if it was not valid JSON
}
