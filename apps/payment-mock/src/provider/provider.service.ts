import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { REDIS, signWebhook, currentCorrelationId } from "@app/shared";
import { randomUUID } from "crypto";
import Redis from "ioredis";

const DAY_SECONDS = 86_400;
const MAX_DELIVERIES = 5;
type Outcome = "succeeded" | "failed";
interface PaymentRecord {
  payment_id: string;
  amount_paise: number;
  outcome: Outcome;
}

// A stand-in for a real payment provider (think Stripe or Razorpay): you call
// its API, it answers 202 at once, and the result arrives later as a signed
// webhook. Idempotent on order_id. Scheduled webhooks live in memory: a restart
// loses them, like a provider that never calls back; Checkout's timeout covers it.
@Injectable()
export class ProviderService implements OnModuleDestroy {
  private readonly logger = new Logger(ProviderService.name);
  private readonly timers = new Set<NodeJS.Timeout>();
  private stopped = false;
  private readonly cfg: Record<string, number>;
  private readonly secret: string;
  private readonly webhookUrl: string;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    config: ConfigService,
  ) {
    const num = (name: string, fallback: number) =>
      Number(config.get(name) ?? fallback);
    this.cfg = {
      failRate: num("PAYMENT_FAIL_RATE", 0.2),
      duplicateRate: num("PAYMENT_DUPLICATE_RATE", 0.1),
      lateRate: num("PAYMENT_LATE_RATE", 0.05),
      minDelay: num("PAYMENT_MIN_DELAY_MS", 500),
      maxDelay: num("PAYMENT_MAX_DELAY_MS", 3000),
      // Past Checkout's payment deadline, so the cancel-then-refund path runs.
      lateDelay: num(
        "PAYMENT_LATE_DELAY_MS",
        (num("PAYMENT_TIMEOUT_SECONDS", 60) + 5) * 1000,
      ),
      retryBase: num("PAYMENT_RETRY_BASE_MS", 1000),
    };
    this.secret = config.getOrThrow("PAYMENT_WEBHOOK_SECRET");
    this.webhookUrl = config.getOrThrow("WEBHOOK_URL");
  }

  onModuleDestroy() {
    this.stopped = true;
    this.timers.forEach(clearTimeout);
  }

  async pay(orderId: string, amount: number): Promise<{ payment_id: string }> {
    const record: PaymentRecord = {
      payment_id: `pay_${randomUUID()}`,
      amount_paise: amount,
      outcome: Math.random() < this.cfg.failRate ? "failed" : "succeeded",
    };
    // SET NX: only the first call for an order creates a payment. Repeats get the same one.
    const created = await this.redis.set(
      `payment:${orderId}`,
      JSON.stringify(record),
      "EX",
      DAY_SECONDS,
      "NX",
    );
    if (!created) return { payment_id: (await this.find(orderId))!.payment_id };

    const event = {
      event_id: randomUUID(),
      type: `payment.${record.outcome}`,
      order_id: orderId,
      payment_id: record.payment_id,
      amount_paise: amount,
    };
    const delay =
      Math.random() < this.cfg.lateRate ? this.cfg.lateDelay : this.delay();
    this.later(delay, () => this.deliver(event));
    if (Math.random() < this.cfg.duplicateRate)
      this.later(delay + 50, () => this.deliver(event));
    return { payment_id: record.payment_id };
  }

  async refund(orderId: string): Promise<{ refund_id: string }> {
    const payment = await this.find(orderId);
    if (!payment) throw new NotFoundException("no payment for this order");
    if (payment.outcome !== "succeeded")
      throw new ConflictException("payment did not succeed");
    const refundId = `re_${randomUUID()}`;
    const created = await this.redis.set(
      `refund:${orderId}`,
      refundId,
      "EX",
      DAY_SECONDS,
      "NX",
    );
    if (!created)
      return { refund_id: (await this.redis.get(`refund:${orderId}`))! };
    this.later(this.delay(), () =>
      this.deliver({
        event_id: randomUUID(),
        type: "refund.succeeded",
        order_id: orderId,
        payment_id: payment.payment_id,
        refund_id: refundId,
        amount_paise: payment.amount_paise,
      }),
    );
    return { refund_id: refundId };
  }

  private async find(orderId: string): Promise<PaymentRecord | null> {
    const raw = await this.redis.get(`payment:${orderId}`);
    return raw ? JSON.parse(raw) : null;
  }

  // Like real providers: retry on any non-2xx or network error, with backoff,
  // re-signing each attempt with a fresh timestamp. Same event_id every time.
  private async deliver(
    event: Record<string, unknown>,
    attempt = 1,
  ): Promise<void> {
    const raw = JSON.stringify(event);
    try {
      const res = await fetch(this.webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature": signWebhook(this.secret, raw),
          // Echo the caller's correlation ID, like a real provider echoes merchant
          // metadata: the saga's later log lines stay on the same trace. The
          // request context survives the setTimeout that schedules this delivery.
          ...(currentCorrelationId() ? { "x-correlation-id": currentCorrelationId() } : {}),
        },
        body: raw,
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      const reason = (err as Error).message;
      if (attempt >= MAX_DELIVERIES) {
        this.logger.error(
          `gave up on ${event.type} ${event.event_id} after ${attempt} attempts: ${reason}`,
        );
        return;
      }
      this.logger.warn(
        `${event.type} ${event.event_id} attempt ${attempt} failed: ${reason}`,
      );
      this.later(this.cfg.retryBase * 2 ** (attempt - 1), () =>
        this.deliver(event, attempt + 1),
      );
    }
  }

  private delay() {
    return (
      this.cfg.minDelay +
      Math.random() * (this.cfg.maxDelay - this.cfg.minDelay)
    );
  }

  private later(ms: number, fn: () => Promise<void>) {
    if (this.stopped) return;
    const t = setTimeout(() => {
      this.timers.delete(t);
      void fn();
    }, ms);
    this.timers.add(t);
  }
}
