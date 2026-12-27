import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PG_POOL } from "@app/shared";
import { randomUUID } from "crypto";
import { Pool } from "pg";
import { returnStock, writeOutbox } from "./stock";

interface Released {
  id: string;
  store_id: string;
  product_id: string;
  qty: number;
}

// Gives stock back from holds whose TTL has passed. Runs in every Inventory
// instance; SKIP LOCKED lets instances share the work without double-releasing.
// Correctness never depends on its timing: holds are also checked against now().
@Injectable()
export class ExpirySweeper
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(ExpirySweeper.name);
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    config: ConfigService,
  ) {
    this.intervalMs = Number(config.get("SWEEPER_INTERVAL_MS") ?? 1000);
    this.batchSize = Number(config.get("SWEEPER_BATCH_SIZE") ?? 100);
  }

  onApplicationBootstrap() {
    if (this.intervalMs <= 0) return; // disabled (tests drive sweepOnce directly)
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
  }

  onApplicationShutdown() {
    clearInterval(this.timer);
  }

  // Skip a tick if the last one is still running; never let an error escape the timer.
  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const n = await this.sweepOnce();
      if (n > 0) this.logger.log(`released ${n} expired reservations`);
    } catch (err) {
      this.logger.error(`sweep failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  // One batch in one transaction. Returns how many holds were released.
  async sweepOnce(): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Claim due holds; rows another sweeper has locked are skipped, not waited on.
      // The UPDATE re-checks status = 'HELD': a later commit (payment) and this
      // release both require HELD, so exactly one of them can win.
      const { rows: released } = await client.query<Released>(
        `UPDATE inventory.reservations r
            SET status = 'RELEASED'
          WHERE r.status = 'HELD'
            AND r.id IN (SELECT id FROM inventory.reservations
                          WHERE status = 'HELD' AND expires_at < now()
                          ORDER BY expires_at
                          LIMIT $1
                          FOR UPDATE SKIP LOCKED)
         RETURNING r.id, r.store_id, r.product_id, r.qty`,
        [this.batchSize],
      );
      if (released.length === 0) {
        await client.query("COMMIT");
        return 0;
      }

      // One stock update per product, in a fixed order so two sweepers can't deadlock.
      const units = new Map<
        string,
        { store: string; product: string; qty: number }
      >();
      for (const r of released) {
        const key = `${r.store_id}:${r.product_id}`;
        const entry = units.get(key) ?? {
          store: r.store_id,
          product: r.product_id,
          qty: 0,
        };
        entry.qty += r.qty;
        units.set(key, entry);
      }
      const correlationId = `sweep-${randomUUID()}`;
      for (const [, u] of [...units].sort(([a], [b]) => a.localeCompare(b))) {
        await returnStock(client, u.store, u.product, u.qty, correlationId);
      }
      for (const r of released) {
        await writeOutbox(
          client,
          "reservation.expired",
          `${r.store_id}:${r.product_id}`,
          correlationId,
          { reservation_id: r.id },
        );
      }

      await client.query("COMMIT");
      return released.length;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
