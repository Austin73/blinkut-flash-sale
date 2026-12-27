import {
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import Redis from "ioredis";
import { Pool, PoolClient } from "pg";
import { EventEnvelope, partitionOf, streamName } from "./events";
import { registerRelay } from "./pipeline-metrics";

export interface OutboxRelayOptions {
  schema: string; // reads <schema>.outbox, publishes to <schema>.events.<p>
  lockId: number; // advisory lock naming "this service's relay"; unique per service
}

interface OutboxRow {
  id: string;
  event_id: string;
  type: string;
  key: string;
  correlation_id: string;
  payload: Record<string, unknown>;
  created_at: Date;
}

// Publishes outbox rows to Redis Streams. At least once: a crash between XADD
// and marking the row re-publishes it, so consumers dedupe on event_id.
// Ordered: only the instance holding the advisory lock publishes (no SKIP LOCKED
// here, unlike the sweeper, because parallel relays would reorder events).
// Each service subclasses it with its own schema and lock id.
export abstract class OutboxRelayBase
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(this.constructor.name);
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly maxLen: number;
  private leader?: PoolClient; // the session that holds the lock
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly pool: Pool,
    private readonly redis: Redis,
    config: ConfigService,
    private readonly opts: OutboxRelayOptions,
  ) {
    this.intervalMs = Number(config.get("RELAY_INTERVAL_MS") ?? 200);
    this.batchSize = Number(config.get("RELAY_BATCH_SIZE") ?? 500);
    this.maxLen = Number(config.get("STREAM_MAXLEN") ?? 100_000);
    registerRelay(opts.schema, pool);
  }

  onApplicationBootstrap() {
    if (this.intervalMs <= 0) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
  }

  // Before the pool closes (onApplicationShutdown): give the lock back.
  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.resign();
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.publishOnce();
    } catch (err) {
      this.logger.warn(`publish failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  // Returns how many events were published (0 if this instance is a standby).
  async publishOnce(): Promise<number> {
    if (!(await this.ensureLeader())) return 0;
    const client = this.leader!;
    const { rows } = await client.query<OutboxRow>(
      `SELECT id, event_id, type, key, correlation_id, payload, created_at
         FROM ${this.opts.schema}.outbox WHERE published_at IS NULL ORDER BY id LIMIT $1`,
      [this.batchSize],
    );
    if (rows.length === 0) return 0;

    // One pipeline: Redis applies the XADDs in the order sent.
    const pipeline = this.redis.pipeline();
    for (const row of rows) {
      const envelope: EventEnvelope = {
        event_id: row.event_id,
        type: row.type,
        version: 1,
        occurred_at: row.created_at.toISOString(),
        correlation_id: row.correlation_id,
        key: row.key,
        payload: row.payload,
      };
      pipeline.xadd(
        streamName(this.opts.schema, partitionOf(row.key)),
        "MAXLEN",
        "~",
        this.maxLen,
        "*",
        "event",
        JSON.stringify(envelope),
      );
    }
    const results = await pipeline.exec();
    const failed = results?.find(([err]) => err);
    if (!results || failed) throw failed?.[0] ?? new Error("pipeline aborted");

    await this.markPublished(
      client,
      rows.map((r) => r.id),
    );
    await this.afterPublish(rows).catch((err: Error) =>
      this.logger.warn(`afterPublish failed: ${err.message}`));
    return rows.length;
  }

  // Runs after events are published, so after their transactions committed: the
  // place to react to every committed change (e.g. invalidate a cache or flag).
  // Best effort: a failure here is logged, the events stay published.
  protected async afterPublish(_rows: { type: string; payload: Record<string, unknown> }[]): Promise<void> {
  }

  private async markPublished(client: PoolClient, ids: string[]) {
    await client.query(
      `UPDATE ${this.opts.schema}.outbox SET published_at = now() WHERE id = ANY($1)`,
      [ids],
    );
  }

  // Session-level lock: held as long as this connection lives. If the process
  // or connection dies, Postgres frees it and a standby takes over.
  private async ensureLeader(): Promise<boolean> {
    if (this.leader) return true;
    const client = await this.pool.connect();
    const {
      rows: [r],
    } = await client.query("SELECT pg_try_advisory_lock($1) AS ok", [
      this.opts.lockId,
    ]);
    if (!r.ok) {
      client.release();
      return false;
    }
    client.on("error", () => (this.leader = undefined)); // connection lost: lock is gone too
    this.leader = client;
    this.logger.log("became outbox relay leader");
    return true;
  }

  private async resign() {
    const client = this.leader;
    this.leader = undefined;
    if (!client) return;
    try {
      await client.query("SELECT pg_advisory_unlock($1)", [this.opts.lockId]);
      client.release();
    } catch {
      client.release(true); // broken connection: destroy it; the lock went with it
    }
  }
}
