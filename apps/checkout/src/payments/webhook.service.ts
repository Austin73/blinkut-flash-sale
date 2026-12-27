import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { PG_POOL } from "@app/shared";
import { Pool, PoolClient } from "pg";

export interface ProviderEvent {
  event_id: string;
  type: string;
  order_id: string;
  payment_id?: string;
  amount_paise?: number;
}

const OUTBOX = `INSERT INTO checkout.outbox (type, key, correlation_id, payload) VALUES ($1, $2, $3, $4)`;

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // One transaction: record the event (dedupe), move the order, write the next
  // saga event. The order row is locked first, so webhooks for one order queue up;
  // each transition is still guarded on the expected state.
  async apply(e: ProviderEvent, correlationId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const {
        rows: [order],
      } = await client.query(
        `SELECT id, user_id, reservation_id, amount_paise, status FROM checkout.orders
          WHERE id = $1 FOR UPDATE`,
        [e.order_id],
      );
      if (!order) throw new NotFoundException("unknown order");
      if (
        e.type.startsWith("payment.") &&
        e.amount_paise !== Number(order.amount_paise)
      ) {
        this.logger.warn(
          `amount mismatch for ${e.order_id}: got ${e.amount_paise}, expected ${order.amount_paise}`,
        );
        throw new UnprocessableEntityException(
          "amount does not match the order",
        );
      }
      const fresh = await client.query(
        `INSERT INTO checkout.payment_events (event_id, order_id, outcome) VALUES ($1, $2, $3)
         ON CONFLICT (event_id) DO NOTHING`,
        [e.event_id, e.order_id, e.type],
      );
      if (fresh.rowCount)
        await this.transition(client, e, order, correlationId); // else: seen before
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  private async transition(
    client: PoolClient,
    e: ProviderEvent,
    order: Record<string, any>,
    corr: string,
  ) {
    const id = order.id;
    if (e.type === "payment.succeeded") {
      const moved = await client.query(
        `UPDATE checkout.orders SET status = 'CONFIRMING', updated_at = now()
          WHERE id = $1 AND status = 'PENDING_PAYMENT'`,
        [id],
      );
      if (moved.rowCount) {
        await client.query(OUTBOX, [
          "payment.succeeded",
          id,
          corr,
          {
            order_id: id,
            reservation_id: order.reservation_id,
            user_id: order.user_id,
            payment_id: e.payment_id,
          },
        ]);
        return;
      }
      // Paid after we gave up (timeout or failure): refund, once, whatever the event_id.
      const refund = await client.query(
        `UPDATE checkout.orders SET refund_status = 'REQUESTED', updated_at = now()
          WHERE id = $1 AND status = 'CANCELLED' AND refund_status IS NULL`,
        [id],
      );
      if (refund.rowCount) {
        await client.query(OUTBOX, [
          "refund.requested",
          id,
          corr,
          {
            order_id: id,
            payment_id: e.payment_id,
            amount_paise: e.amount_paise,
          },
        ]);
      }
      return;
    }
    if (e.type === "payment.failed") {
      const moved = await client.query(
        `UPDATE checkout.orders SET status = 'CANCELLED', updated_at = now()
          WHERE id = $1 AND status = 'PENDING_PAYMENT'`,
        [id],
      );
      if (moved.rowCount) {
        await client.query(OUTBOX, [
          "order.cancelled",
          id,
          corr,
          {
            order_id: id,
            user_id: order.user_id,
            reservation_id: order.reservation_id,
            reason: "payment_failed",
          },
        ]);
      }
      return;
    }
    if (e.type === "refund.succeeded") {
      await client.query(
        `UPDATE checkout.orders SET refund_status = 'DONE', updated_at = now() WHERE id = $1`,
        [id],
      );
      return;
    }
    this.logger.log(`ignoring provider event type ${e.type}`); // recorded, no effect
  }
}
