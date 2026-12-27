import { Inject, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { EventEnvelope, PG_POOL, REDIS, StreamConsumerBase } from "@app/shared";
import Redis from "ioredis";
import { Pool, PoolClient } from "pg";
import { returnStock, writeOutbox } from "../reserve/stock";

interface SagaPayload {
  order_id: string;
  reservation_id: string;
  user_id?: string;
}

// Inventory's half of the checkout saga. DB-only effects, so the default
// handle(): dedupe (inventory.processed_events) and effect in one transaction.
// Results are keyed by order id, so Checkout reads each order's results in order.
@Injectable()
export class SagaConsumer extends StreamConsumerBase {
  private readonly log = new Logger(SagaConsumer.name);

  constructor(
    @Inject(PG_POOL) pool: Pool,
    @Inject(REDIS) redis: Redis,
    config: ConfigService,
  ) {
    super(pool, redis, config, {
      schema: "inventory",
      group: "inventory",
      producer: "checkout",
    });
  }

  protected handles(type: string) {
    return type === "payment.succeeded" || type === "order.cancelled";
  }

  protected async apply(client: PoolClient, e: EventEnvelope): Promise<void> {
    const p = e.payload as unknown as SagaPayload;
    // Lock the hold. Same order as the sweeper (reservation, then stock): no deadlock.
    // The sweeper uses SKIP LOCKED, so while we hold it, it is skipped.
    const {
      rows: [hold],
    } = await client.query(
      `SELECT id, user_id, store_id, product_id, qty, status FROM inventory.reservations
        WHERE id = $1 FOR UPDATE`,
      [p.reservation_id],
    );
    const result = { order_id: p.order_id, reservation_id: p.reservation_id };

    if (e.type === "payment.succeeded") {
      if (hold?.status === "COMMITTED") return; // already done by an earlier event
      // Expired but not yet swept still commits: the units were never given back.
      const reason = !hold
        ? "not_found"
        : hold.status !== "HELD"
          ? "not_held"
          : hold.user_id !== p.user_id
            ? "owner_mismatch"
            : null;
      if (reason) {
        if (reason === "owner_mismatch")
          this.log.warn(
            `owner mismatch on ${p.reservation_id} for ${p.order_id}`,
          );
        await writeOutbox(
          client,
          "reservation.commit_rejected",
          p.order_id,
          e.correlation_id,
          { ...result, reason },
        );
        return;
      }
      await client.query(
        "UPDATE inventory.reservations SET status = 'COMMITTED' WHERE id = $1 AND status = 'HELD'",
        [hold.id],
      );
      await writeOutbox(
        client,
        "reservation.committed",
        p.order_id,
        e.correlation_id,
        result,
      );
      return;
    }

    // order.cancelled: release if still held; if the sweeper got there first, nothing to do.
    if (hold?.status !== "HELD") return;
    await client.query(
      "UPDATE inventory.reservations SET status = 'RELEASED' WHERE id = $1 AND status = 'HELD'",
      [hold.id],
    );
    await returnStock(
      client,
      hold.store_id,
      hold.product_id,
      hold.qty,
      e.correlation_id,
    );
    await writeOutbox(
      client,
      "reservation.released",
      p.order_id,
      e.correlation_id,
      result,
    );
  }
}
