import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { Pool } from "pg";
import request from "supertest";
import { signWebhook } from "@app/shared";
import { AppModule } from "../../apps/checkout/src/app.module";
import { PaymentTimeoutSweeper } from "../../apps/checkout/src/saga/payment-timeout.sweeper";
import { createTestDatabase, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

const SECRET = "whsec_test";

// Checkout's deadline: an order still waiting for payment after payment_due_at is
// cancelled, and Inventory is told to release the stock.
describe("PaymentTimeoutSweeper", () => {
  let pool: Pool;
  let app: INestApplication;
  let sweeper: PaymentTimeoutSweeper;

  const addOrder = async (dueIn: string, status = "PENDING_PAYMENT") => (await pool.query(
    `INSERT INTO checkout.orders (user_id, reservation_id, amount_paise, status, payment_due_at)
     VALUES ('u1', gen_random_uuid(), 19800, $1, now() + $2::interval) RETURNING id, reservation_id`,
    [status, dueIn])).rows[0] as { id: string; reservation_id: string };
  const order = async (id: string) =>
    (await pool.query("SELECT status, refund_status FROM checkout.orders WHERE id = $1", [id])).rows[0];
  const outbox = async () => (await pool.query("SELECT type, key, correlation_id, payload FROM checkout.outbox ORDER BY id")).rows;
  const paid = (orderId: string) => {
    const raw = JSON.stringify({ event_id: randomUUID(), type: "payment.succeeded", order_id: orderId,
      payment_id: "pay_1", amount_paise: 19800 });
    return request(app.getHttpServer()).post("/api/payments/webhook").set("content-type", "application/json")
      .set("X-Signature", signWebhook(SECRET, raw)).send(raw);
  };

  beforeAll(async () => {
    pool = await createTestDatabase();
    Object.assign(process.env, {
      DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, PAYMENT_WEBHOOK_SECRET: SECRET,
      INVENTORY_URL: "http://127.0.0.1:1", PAYMENT_PROVIDER_URL: "http://127.0.0.1:1",
      RELAY_INTERVAL_MS: "0", CONSUMER_INTERVAL_MS: "0", PAYMENT_SWEEP_INTERVAL_MS: "0",
      PAYMENT_SWEEP_BATCH_SIZE: "20",
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    await app.init();
    sweeper = app.get(PaymentTimeoutSweeper);
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });
  beforeEach(() => pool.query("TRUNCATE checkout.orders, checkout.payment_events, checkout.outbox CASCADE"));

  it("cancels an overdue order with order.cancelled (payment_timeout); leaves the others alone", async () => {
    const late = await addOrder("-1 second");
    const onTime = await addOrder("60 seconds");
    const confirming = await addOrder("-1 second", "CONFIRMING");
    expect(await sweeper.sweepOnce()).toBe(1);
    expect((await order(late.id)).status).toBe("CANCELLED");
    expect((await order(onTime.id)).status).toBe("PENDING_PAYMENT");
    expect((await order(confirming.id)).status).toBe("CONFIRMING");
    const [e] = await outbox();
    expect(e).toEqual({ type: "order.cancelled", key: late.id, correlation_id: expect.stringMatching(/^payment-timeout-/),
      payload: { order_id: late.id, user_id: "u1", reservation_id: late.reservation_id, reason: "payment_timeout" } });
    expect(await outbox()).toHaveLength(1);
  });

  it("two sweeps at once never cancel the same order twice (batches of 20, 50 overdue)", async () => {
    for (let i = 0; i < 50; i++) await addOrder("-1 second");
    let total = 0;
    while (true) {
      const [a, b] = await Promise.all([sweeper.sweepOnce(), sweeper.sweepOnce()]);
      total += a + b;
      if (a + b === 0) break;
    }
    expect(total).toBe(50);
    const { rows: [r] } = await pool.query(
      "SELECT count(*)::int AS events, count(DISTINCT key)::int AS orders FROM checkout.outbox WHERE type = 'order.cancelled'");
    expect(r).toEqual({ events: 50, orders: 50 });
  });

  it("timeout racing a success webhook: CONFIRMING, or CANCELLED with exactly one refund, never both", async () => {
    for (let round = 0; round < 30; round++) {
      await pool.query("TRUNCATE checkout.orders, checkout.payment_events, checkout.outbox CASCADE");
      const o = await addOrder(`${round % 10} milliseconds`);
      const [res] = await Promise.all([paid(o.id), sweeper.sweepOnce()]);
      await sweeper.sweepOnce();
      expect(res.status).toBe(200);
      const s = await order(o.id);
      const types = (await outbox()).map((e) => e.type).sort();
      if (s.status === "CONFIRMING") expect([s.refund_status, types]).toEqual([null, ["payment.succeeded"]]);
      else expect([s, types]).toEqual([{ status: "CANCELLED", refund_status: "REQUESTED" },
        ["order.cancelled", "refund.requested"]]);
    }
  });
});
