import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PG_POOL } from "@app/shared";
import { createHash } from "crypto";
import { Pool } from "pg";

export interface CheckoutResponse {
  id: string;
  status: string;
  amount_paise: number;
  payment_due_at: string;
}
interface Hold {
  qty: number;
  price_paise: number;
}

@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);
  private readonly inventoryUrl: string;
  private readonly paymentSeconds: number;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    config: ConfigService,
  ) {
    this.inventoryUrl = config.getOrThrow("INVENTORY_URL");
    this.paymentSeconds = Number(config.get("PAYMENT_TIMEOUT_SECONDS") ?? 60);
  }

  async checkout(
    userId: string,
    key: string,
    reservationId: string,
    correlationId: string,
  ) {
    const hash = createHash("sha256")
      .update(JSON.stringify({ reservation_id: reservationId }))
      .digest("hex");
    const stored = await this.stored(userId, key, hash);
    if (stored) return stored; // a retry: same response, no second hold or order

    // Before the transaction: never hold a DB connection across an HTTP call.
    // Safe to repeat: hold only ever extends the lease.
    const hold = await this.hold(reservationId, userId, correlationId);

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // A concurrent twin blocks here (reservation_id is UNIQUE) until we commit.
      const {
        rows: [o],
      } = await client.query(
        `INSERT INTO checkout.orders (user_id, reservation_id, amount_paise, status, payment_due_at)
         VALUES ($1, $2, $3, 'PENDING_PAYMENT', now() + make_interval(secs => $4))
         RETURNING id, status, amount_paise, payment_due_at`,
        [
          userId,
          reservationId,
          hold.qty * hold.price_paise,
          this.paymentSeconds,
        ],
      );
      const response: CheckoutResponse = {
        id: o.id,
        status: o.status,
        amount_paise: Number(o.amount_paise),
        payment_due_at: o.payment_due_at.toISOString(),
      };
      await client.query(
        `INSERT INTO checkout.idempotency_keys (user_id, key, request_hash, order_id, response)
         VALUES ($1, $2, $3, $4, $5)`,
        [userId, key, hash, o.id, response],
      );
      await client.query(
        `INSERT INTO checkout.outbox (type, key, correlation_id, payload) VALUES ('order.created', $1, $2, $3)`,
        [
          o.id,
          correlationId,
          {
            order_id: o.id,
            user_id: userId,
            reservation_id: reservationId,
            amount_paise: response.amount_paise,
            payment_due_at: response.payment_due_at,
          },
        ],
      );
      await client.query("COMMIT");
      return response;
    } catch (err) {
      await client.query("ROLLBACK");
      if ((err as { code?: string }).code !== "23505") throw err;
      // Lost a race. Our own key won (twin): replay it. Otherwise another key
      // already has an order for this reservation.
      const winner = await this.stored(userId, key, hash);
      if (winner) return winner;
      throw new ConflictException("this reservation already has an order");
    } finally {
      client.release();
    }
  }

  private async stored(
    userId: string,
    key: string,
    hash: string,
  ): Promise<CheckoutResponse | null> {
    const {
      rows: [row],
    } = await this.pool.query(
      "SELECT request_hash, response FROM checkout.idempotency_keys WHERE user_id = $1 AND key = $2",
      [userId, key],
    );
    if (!row) return null;
    if (row.request_hash !== hash) {
      throw new UnprocessableEntityException(
        "Idempotency-Key was already used with a different body",
      );
    }
    return row.response;
  }

  // Inventory extends the lease past our payment deadline and tells us the price.
  private async hold(
    reservationId: string,
    userId: string,
    correlationId: string,
  ): Promise<Hold> {
    const res = await fetch(
      `${this.inventoryUrl}/internal/reservations/${reservationId}/hold`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-correlation-id": correlationId,
        },
        body: JSON.stringify({ user_id: userId }),
        signal: AbortSignal.timeout(3000),
      },
    ).catch((err: Error) => {
      this.logger.warn(`inventory hold unreachable: ${err.message}`);
      return null;
    });
    if (res?.status === 404)
      throw new NotFoundException("reservation not found");
    if (res?.status === 409)
      throw new ConflictException("reservation expired or no longer held");
    if (!res?.ok)
      throw new ServiceUnavailableException("inventory unavailable, retry");
    return (await res.json()) as Hold;
  }
}
