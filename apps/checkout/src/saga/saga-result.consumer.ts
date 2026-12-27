import { Inject, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { EventEnvelope, PG_POOL, REDIS, StreamConsumerBase } from "@app/shared";
import Redis from "ioredis";
import { Pool, PoolClient } from "pg";

const OUTBOX = "INSERT INTO checkout.outbox (type, key, correlation_id, payload) VALUES ($1, $2, $3, $4)";

// Finishes the saga from Inventory's answer to payment.succeeded. DB-only, so the
// default handle(): dedupe and effect in one transaction. Every transition is
// guarded on CONFIRMING, so a late, repeated or out-of-order result does nothing.
@Injectable()
export class SagaResultConsumer extends StreamConsumerBase {
  constructor(@Inject(PG_POOL) pool: Pool, @Inject(REDIS) redis: Redis, config: ConfigService) {
    super(pool, redis, config, { schema: "checkout", group: "checkout", producer: "inventory" });
  }

  protected handles(type: string) {
    return type === "reservation.committed" || type === "reservation.commit_rejected";
  }

  protected async apply(client: PoolClient, e: EventEnvelope): Promise<void> {
    const { order_id } = e.payload as { order_id: string };
    if (e.type === "reservation.committed") {
      const { rows: [o] } = await client.query(
        `UPDATE checkout.orders SET status = 'CONFIRMED', updated_at = now()
          WHERE id = $1 AND status = 'CONFIRMING' RETURNING user_id, amount_paise`, [order_id]);
      if (o) {
        await client.query(OUTBOX, ["order.confirmed", order_id, e.correlation_id,
          { order_id, user_id: o.user_id, amount_paise: Number(o.amount_paise) }]);
      }
      return;
    }
    // Paid, but the hold was gone (swept before the payment landed): cancel and refund.
    const { rows: [o] } = await client.query(
      `UPDATE checkout.orders SET status = 'CANCELLED', refund_status = 'REQUESTED', updated_at = now()
        WHERE id = $1 AND status = 'CONFIRMING' AND refund_status IS NULL
        RETURNING user_id, reservation_id, amount_paise`, [order_id]);
    if (!o) return;
    await client.query(OUTBOX, ["refund.requested", order_id, e.correlation_id,
      { order_id, amount_paise: Number(o.amount_paise) }]);
    // For notification; Inventory's release of an already-released hold is a no-op.
    await client.query(OUTBOX, ["order.cancelled", order_id, e.correlation_id,
      { order_id, user_id: o.user_id, reservation_id: o.reservation_id, reason: "commit_rejected" }]);
  }
}
