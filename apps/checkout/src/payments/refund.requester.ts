import { Inject, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { EventEnvelope, Outcome, PG_POOL, REDIS, StreamConsumerBase } from "@app/shared";
import Redis from "ioredis";
import { Pool } from "pg";

// Outbox-driven side effect, like PaymentRequester: refund.requested → the
// provider's refund API, at least once. "Refunded once" comes from the provider's
// Idempotency-Key (the order id). The provider's refund.succeeded webhook marks it DONE.
@Injectable()
export class RefundRequester extends StreamConsumerBase {
  private readonly providerUrl: string;

  constructor(@Inject(PG_POOL) private readonly db: Pool, @Inject(REDIS) redis: Redis, config: ConfigService) {
    super(db, redis, config, { schema: "checkout", group: "checkout-refunds", producer: "checkout" });
    this.providerUrl = config.getOrThrow("PAYMENT_PROVIDER_URL");
  }

  protected handles(type: string) {
    return type === "refund.requested";
  }

  protected async apply(): Promise<void> {
    throw new Error("unused: handle() is overridden"); // effect is an HTTP call
  }

  protected async handle(e: EventEnvelope): Promise<Outcome> {
    if (!this.handles(e.type)) return "skipped";
    const { order_id } = e.payload as { order_id: string };
    const { rows: [o] } = await this.db.query("SELECT refund_status FROM checkout.orders WHERE id = $1", [order_id]);
    if (o?.refund_status !== "REQUESTED") return "skipped"; // already DONE, or nothing to refund
    const res = await fetch(`${this.providerUrl}/v1/refunds`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": order_id, "x-correlation-id": e.correlation_id },
      body: JSON.stringify({ order_id }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`provider answered ${res.status}`);
    return "applied";
  }
}
