import { Inject, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  EventEnvelope,
  Outcome,
  PG_POOL,
  REDIS,
  StreamConsumerBase,
} from "@app/shared";
import Redis from "ioredis";
import { Pool } from "pg";

// Outbox-driven side effect: the checkout request only commits the order and
// order.created; this consumer then asks the provider to take the payment, at
// least once. "Charged once" comes from the provider's Idempotency-Key (the
// order id), not from processed_events: so no DB transaction around the HTTP call.
// Failures back off and retry; after the attempt limit the event goes to
// checkout-payments.dlq and the payment timeout cancels the order.
@Injectable()
export class PaymentRequester extends StreamConsumerBase {
  private readonly providerUrl: string;

  constructor(
    @Inject(PG_POOL) private readonly db: Pool,
    @Inject(REDIS) redis: Redis,
    config: ConfigService,
  ) {
    super(db, redis, config, {
      schema: "checkout",
      group: "checkout-payments",
      producer: "checkout",
    });
    this.providerUrl = config.getOrThrow("PAYMENT_PROVIDER_URL");
  }

  protected handles(type: string) {
    return type === "order.created";
  }

  protected async apply(): Promise<void> {
    throw new Error("unused: handle() is overridden"); // effect is an HTTP call, see handle()
  }

  protected async handle(e: EventEnvelope): Promise<Outcome> {
    if (!this.handles(e.type)) return "skipped";
    const { order_id, amount_paise } = e.payload as {
      order_id: string;
      amount_paise: number;
    };
    // Read outside any transaction. If it timed out meanwhile, don't charge.
    const {
      rows: [order],
    } = await this.db.query(
      "SELECT status FROM checkout.orders WHERE id = $1",
      [order_id],
    );
    if (order?.status !== "PENDING_PAYMENT") return "skipped";

    const res = await fetch(`${this.providerUrl}/v1/payments`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": order_id,
        "x-correlation-id": e.correlation_id,
      },
      body: JSON.stringify({ order_id, amount_paise }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`provider answered ${res.status}`);
    return "applied";
  }
}
