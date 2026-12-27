import { Inject, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { EventEnvelope, PG_POOL, REDIS, StreamConsumerBase } from "@app/shared";
import Redis from "ioredis";
import { Pool, PoolClient } from "pg";

// Tells the customer how their order ended. "Sending" is a structured log line
// (no real email or SMS here). Dedupe on (order_id, kind), not just event_id, so
// two different events about the same outcome still send one message.
// With a real provider this would be an HTTP side effect (see PaymentRequester).
@Injectable()
export class NotificationConsumer extends StreamConsumerBase {
  private readonly out = new Logger("Notify");

  constructor(@Inject(PG_POOL) pool: Pool, @Inject(REDIS) redis: Redis, config: ConfigService) {
    super(pool, redis, config, {
      schema: "notification", group: "notification", producer: "checkout",
      startFrom: "$", // side effects: never message customers about old history
    });
  }

  protected handles(type: string) {
    return type === "order.confirmed" || type === "order.cancelled";
  }

  protected async apply(client: PoolClient, e: EventEnvelope): Promise<void> {
    const p = e.payload as { order_id: string; user_id: string; reason?: string };
    const first = await client.query(
      "INSERT INTO notification.sent (order_id, kind) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [p.order_id, e.type]);
    if (!first.rowCount) return; // already told them
    this.out.log({
      notification: e.type, order_id: p.order_id, user_id: p.user_id,
      ...(p.reason ? { reason: p.reason } : {}), correlation_id: e.correlation_id,
    });
  }
}
