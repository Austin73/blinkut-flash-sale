import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PG_POOL } from "@app/shared";
import { randomUUID } from "crypto";
import { Pool } from "pg";

// Checkout's payment deadline. Runs in every instance, like Inventory's expiry
// sweeper: SKIP LOCKED lets instances share the work, and the outer UPDATE
// re-checks PENDING_PAYMENT, so a success webhook and this sweep cannot both win.
// A payment that lands after we cancelled is refunded by the webhook handler.
@Injectable()
export class PaymentTimeoutSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PaymentTimeoutSweeper.name);
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(@Inject(PG_POOL) private readonly pool: Pool, config: ConfigService) {
    this.intervalMs = Number(config.get("PAYMENT_SWEEP_INTERVAL_MS") ?? 1000);
    this.batchSize = Number(config.get("PAYMENT_SWEEP_BATCH_SIZE") ?? 100);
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
      const n = await this.sweepOnce();
      if (n > 0) this.logger.log(`cancelled ${n} orders past their payment deadline`);
    } catch (err) {
      this.logger.error(`payment sweep failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  // One batch in one transaction. Returns how many orders were cancelled.
  async sweepOnce(): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `UPDATE checkout.orders o SET status = 'CANCELLED', updated_at = now()
          WHERE o.status = 'PENDING_PAYMENT'
            AND o.id IN (SELECT id FROM checkout.orders
                          WHERE status = 'PENDING_PAYMENT' AND payment_due_at < now()
                          ORDER BY payment_due_at LIMIT $1
                          FOR UPDATE SKIP LOCKED)
         RETURNING o.id, o.user_id, o.reservation_id`,
        [this.batchSize],
      );
      const correlationId = `payment-timeout-${randomUUID()}`;
      for (const o of rows) {
        await client.query(
          "INSERT INTO checkout.outbox (type, key, correlation_id, payload) VALUES ('order.cancelled', $1, $2, $3)",
          [o.id, correlationId, { order_id: o.id, user_id: o.user_id, reservation_id: o.reservation_id, reason: "payment_timeout" }],
        );
      }
      await client.query("COMMIT");
      return rows.length;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
