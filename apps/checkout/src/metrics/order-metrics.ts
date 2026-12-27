import { Inject, Injectable } from "@nestjs/common";
import { metrics, PG_POOL, shared } from "@app/shared";
import { Pool } from "pg";
import { Gauge } from "prom-client";

// Read at scrape time. orders_oldest_overdue_seconds should stay near the sweep
// interval: if it grows, the payment-timeout sweeper is stuck or starving.
let pool: Pool | undefined;

const snapshot = shared(async () => {
  if (!pool) return null;
  const [byStatus, overdue] = await Promise.all([
    pool.query("SELECT status, count(*)::int AS n FROM checkout.orders GROUP BY status"),
    pool.query(`SELECT coalesce(extract(epoch FROM now() - min(payment_due_at)), 0)::float AS age
                  FROM checkout.orders WHERE status = 'PENDING_PAYMENT' AND payment_due_at < now()`),
  ]).catch(() => [null, null]);
  return byStatus && overdue ? { byStatus: byStatus.rows as { status: string; n: number }[], overdue: overdue.rows[0].age as number } : null;
});

new Gauge({
  name: "orders", help: "Orders by status", labelNames: ["status"], registers: [metrics],
  async collect() {
    const s = await snapshot();
    if (!s) return;
    this.reset();
    for (const r of s.byStatus) this.set({ status: r.status }, r.n);
  },
});
new Gauge({
  name: "orders_oldest_overdue_seconds", help: "How long the oldest unpaid order has been past its payment deadline (0 if none)",
  registers: [metrics],
  async collect() {
    const s = await snapshot();
    if (s) this.set(s.overdue);
  },
});

@Injectable()
export class OrderMetrics {
  constructor(@Inject(PG_POOL) p: Pool) {
    pool = p;
  }
}
