import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PG_POOL } from "@app/shared";
import { Pool } from "pg";
import { SoldOutFlags } from "./sold-out";
import { WaitingRoom } from "./waiting-room";
import { TooManyRequests } from "./too-many";
import { reserveOutcomes } from "./reserve-metrics";

export interface HeldReservation {
  reservation_id: string;
  store_id: string;
  product_id: string;
  qty: number;
  price_paise: number;
  expires_at: string;
}

export interface ReserveInput {
  userId: string;
  storeId: string;
  productId: string;
  qty: number;
  correlationId: string;
}

@Injectable()
export class ReservationService {
  private readonly ttlSeconds: number;
  private readonly maxPoolWaiting: number;
  private readonly holdSeconds: number;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    config: ConfigService,
    private readonly soldOut: SoldOutFlags,
    private readonly waitingRoom: WaitingRoom,
  ) {
    this.ttlSeconds = Number(config.get("RESERVATION_TTL_SECONDS") ?? 120);
    this.maxPoolWaiting = Number(config.get("MAX_POOL_WAITING") ?? 50);
    // Outlives Checkout's payment timeout, so Checkout always gives up first.
    this.holdSeconds = Number(config.get("PAYMENT_TIMEOUT_SECONDS") ?? 60) + 30;
  }

  // Extends a valid lease for the payment window. Check and extend are one
  // statement: if the sweeper locked the row first, this waits, re-checks
  // status = 'HELD' on the committed row and matches nothing. greatest() never
  // shortens a lease, so repeating the call is harmless.
  async hold(id: string, userId: string): Promise<HeldReservation> {
    const {
      rows: [held],
    } = await this.pool.query(
      `UPDATE inventory.reservations
          SET expires_at = greatest(expires_at, now() + make_interval(secs => $3))
        WHERE id = $1 AND user_id = $2 AND status = 'HELD' AND expires_at > now()
        RETURNING id, store_id, product_id, qty, price_paise, expires_at`,
      [id, userId, this.holdSeconds],
    );
    if (held) {
      return {
        reservation_id: held.id,
        store_id: held.store_id,
        product_id: held.product_id,
        qty: held.qty,
        price_paise: Number(held.price_paise),
        expires_at: held.expires_at.toISOString(),
      };
    }
    const { rowCount } = await this.pool.query(
      "SELECT 1 FROM inventory.reservations WHERE id = $1 AND user_id = $2",
      [id, userId],
    );
    // Someone else's looks exactly like a missing one: existence is not revealed.
    if (!rowCount) throw new NotFoundException("reservation not found");
    throw new ConflictException("reservation expired or no longer held");
  }

  // One transaction: stock, reservation and outbox event commit together or not at all.
  async reserve(r: ReserveInput): Promise<string> {
    // Cheap answer for a sold-out product: no DB connection, no row lock.
    if (await this.soldOut.isSoldOut(r.storeId, r.productId)) {
      reserveOutcomes.inc({ outcome: "sold_out_cached" });
      throw new ConflictException("sold out");
    }
    // Flash products: queue before Postgres (409 above first: no point waiting for nothing).
    await this.waitingRoom.admit(r.storeId, r.productId, r.userId).catch((err) => {
      reserveOutcomes.inc({ outcome: "waiting_room" });
      throw err;
    });
    // A held request may come out after the product sold out: ask the flag again.
    if (await this.soldOut.isSoldOut(r.storeId, r.productId)) {
      reserveOutcomes.inc({ outcome: "sold_out_cached" });
      throw new ConflictException("sold out");
    }
    // Backpressure: if the DB is slow, requests pile up waiting for a connection and
    // all time out together (and clients retry, making it worse). Shed early instead.
    if (this.pool.waitingCount >= this.maxPoolWaiting) {
      reserveOutcomes.inc({ outcome: "overloaded" });
      // Jittered: shed clients (already admitted by the waiting room) would otherwise
      // all retry on the same second and overload the pool again (a feedback loop
      // the full load test showed: ~1000 sheds).
      throw new TooManyRequests(1 + Math.floor(Math.random() * 3), { error: "overloaded" });
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Atomic and conditional. Concurrent buyers queue on the row lock; after
      // the lock, Postgres re-checks the WHERE on the latest row. 0 rows: not enough.
      const {
        rows: [stock],
      } = await client.query(
        `UPDATE inventory.stock
            SET available = available - $3, version = version + 1
          WHERE store_id = $1 AND product_id = $2 AND available >= $3
         RETURNING available, version, price_paise`,
        [r.storeId, r.productId, r.qty],
      );
      if (!stock) {
        const { rows: [known] } = await client.query(
          "SELECT available FROM inventory.stock WHERE store_id = $1 AND product_id = $2",
          [r.storeId, r.productId],
        );
        if (!known) {
          reserveOutcomes.inc({ outcome: "not_found" });
          throw new NotFoundException("product not stocked at this store");
        }
        // Only at zero: "not enough for qty 3" must not block someone asking for 1.
        if (known.available === 0) await this.soldOut.mark(r.storeId, r.productId);
        reserveOutcomes.inc({ outcome: "sold_out" });
        throw new ConflictException("sold out");
      }

      // Price is copied: Checkout charges what the user agreed to, not today's price.
      // expires_at uses the DB clock, the same clock the expiry sweeper will use.
      const {
        rows: [reservation],
      } = await client.query(
        `INSERT INTO inventory.reservations
                (user_id, store_id, product_id, qty, price_paise, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6))
         RETURNING id`,
        [
          r.userId,
          r.storeId,
          r.productId,
          r.qty,
          stock.price_paise,
          this.ttlSeconds,
        ],
      );

      // Absolute values plus a version, so consumers can ignore stale or repeated events.
      await client.query(
        `INSERT INTO inventory.outbox (type, key, correlation_id, payload)
         VALUES ('stock.changed', $1, $2, $3)`,
        [
          `${r.storeId}:${r.productId}`,
          r.correlationId,
          {
            store_id: r.storeId,
            product_id: r.productId,
            available: stock.available,
            stock_version: Number(stock.version), // pg returns bigint as a string
          },
        ],
      );

      await client.query("COMMIT");
      reserveOutcomes.inc({ outcome: "reserved" });
      if (stock.available === 0) await this.soldOut.mark(r.storeId, r.productId); // after commit
      return reservation.id;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
