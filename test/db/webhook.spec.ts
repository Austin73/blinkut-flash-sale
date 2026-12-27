import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { Pool } from "pg";
import request from "supertest";
import { signWebhook } from "@app/shared";
import { AppModule } from "../../apps/checkout/src/app.module";
import { createTestDatabase, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

const SECRET = "whsec_test";
const now = () => Math.floor(Date.now() / 1000);

describe("POST /api/payments/webhook", () => {
  let pool: Pool;
  let app: INestApplication;

  // Sends exactly these bytes, signed (by default correctly) over exactly these bytes.
  const send = (raw: string, opts: { secret?: string; t?: number; header?: string | null } = {}) => {
    const req = request(app.getHttpServer()).post("/api/payments/webhook").set("content-type", "application/json");
    const header = opts.header !== undefined ? opts.header : signWebhook(opts.secret ?? SECRET, raw, opts.t ?? now());
    return (header === null ? req : req.set("X-Signature", header)).send(raw);
  };
  const event = (orderId: string, type: string, extra: object = {}) => JSON.stringify({
    event_id: randomUUID(), type, order_id: orderId, payment_id: "pay_1", amount_paise: 19800, ...extra,
  });
  const addOrder = async (status = "PENDING_PAYMENT") => (await pool.query(
    `INSERT INTO checkout.orders (user_id, reservation_id, amount_paise, status, payment_due_at)
     VALUES ('u1', gen_random_uuid(), 19800, $1, now() + interval '60 seconds') RETURNING id`,
    [status])).rows[0].id as string;
  const order = async (id: string) =>
    (await pool.query("SELECT status, refund_status, reservation_id FROM checkout.orders WHERE id = $1", [id])).rows[0];
  const outbox = async () =>
    (await pool.query("SELECT type, key, payload FROM checkout.outbox ORDER BY id")).rows;
  const received = async () => Number((await pool.query("SELECT count(*) FROM checkout.payment_events")).rows[0].count);

  beforeAll(async () => {
    pool = await createTestDatabase();
    Object.assign(process.env, {
      DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, PAYMENT_WEBHOOK_SECRET: SECRET,
      INVENTORY_URL: "http://127.0.0.1:1", PAYMENT_PROVIDER_URL: "http://127.0.0.1:1",
      RELAY_INTERVAL_MS: "0", CONSUMER_INTERVAL_MS: "0",
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ rawBody: true }); // as in main.ts
    await app.init();
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });
  beforeEach(() => pool.query("TRUNCATE checkout.orders, checkout.payment_events, checkout.outbox CASCADE"));

  it("payment.succeeded on a waiting order: CONFIRMING, and payment.succeeded for Inventory to commit", async () => {
    const id = await addOrder();
    await send(event(id, "payment.succeeded")).expect(200);
    const o = await order(id);
    expect(o.status).toBe("CONFIRMING");
    expect(await outbox()).toEqual([{
      type: "payment.succeeded", key: id,
      payload: { order_id: id, reservation_id: o.reservation_id, user_id: "u1", payment_id: "pay_1" },
    }]);
    expect(await received()).toBe(1);
  });

  it("verifies the raw bytes: odd whitespace and key order still verify", async () => {
    const id = await addOrder();
    const raw = `{ "amount_paise" : 19800,\n  "type":"payment.succeeded", "order_id":"${id}",  "event_id":"${randomUUID()}" }`;
    await send(raw).expect(200);
    expect((await order(id)).status).toBe("CONFIRMING");
  });

  it("the same event delivered twice, or 5 times at once: one transition, one outbox row", async () => {
    const id = await addOrder();
    const raw = event(id, "payment.succeeded");
    await send(raw).expect(200);
    await send(raw).expect(200);
    const other = await addOrder();
    const raw2 = event(other, "payment.succeeded");
    const replies = await Promise.all(Array.from({ length: 5 }, () => send(raw2)));
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect((await outbox()).map((e) => e.key)).toEqual([id, other]);
    expect(await received()).toBe(2);
  });

  it("payment.failed on a waiting order: CANCELLED, and order.cancelled for Inventory to release", async () => {
    const id = await addOrder();
    await send(event(id, "payment.failed")).expect(200);
    const o = await order(id);
    expect(o.status).toBe("CANCELLED");
    expect(await outbox()).toEqual([{
      type: "order.cancelled", key: id,
      payload: { order_id: id, user_id: "u1", reservation_id: o.reservation_id, reason: "payment_failed" },
    }]);
  });

  it("a late success on a cancelled order requests exactly one refund, even from two different events", async () => {
    const id = await addOrder("CANCELLED");
    await send(event(id, "payment.succeeded")).expect(200);
    await send(event(id, "payment.succeeded")).expect(200); // a new event_id: dedupe cannot help
    expect(await order(id)).toMatchObject({ status: "CANCELLED", refund_status: "REQUESTED" });
    expect(await outbox()).toEqual([{
      type: "refund.requested", key: id, payload: { order_id: id, payment_id: "pay_1", amount_paise: 19800 },
    }]);
  });

  it("refund.succeeded marks the refund DONE", async () => {
    const id = await addOrder("CANCELLED");
    await send(event(id, "payment.succeeded")).expect(200);
    await send(event(id, "refund.succeeded", { refund_id: "re_1" })).expect(200);
    expect((await order(id)).refund_status).toBe("DONE");
  });

  it("422 when the amount differs from the order's: not confirmed, nothing recorded", async () => {
    const id = await addOrder();
    await send(event(id, "payment.succeeded", { amount_paise: 100 })).expect(422);
    expect((await order(id)).status).toBe("PENDING_PAYMENT");
    expect(await received()).toBe(0);
  });

  it("404 for an unknown order", async () => {
    await send(event(randomUUID(), "payment.succeeded")).expect(404);
    expect(await received()).toBe(0);
  });

  it.each([
    ["a tampered body", (raw: string) => send(raw.replace("19800", "1"), { header: signWebhook(SECRET, raw, now()) })],
    ["the wrong secret", (raw: string) => send(raw, { secret: "whsec_other" })],
    ["a timestamp 301 s old", (raw: string) => send(raw, { t: now() - 301 })],
    ["a timestamp 301 s ahead", (raw: string) => send(raw, { t: now() + 301 })],
    ["a malformed header", (raw: string) => send(raw, { header: "sha256=abc" })],
    ["no header", (raw: string) => send(raw, { header: null })],
  ])("401 for %s, and nothing changes", async (_case, deliver) => {
    const id = await addOrder();
    await deliver(event(id, "payment.succeeded")).expect(401);
    expect((await order(id)).status).toBe("PENDING_PAYMENT");
    expect(await received()).toBe(0);
  });

  it.each([
    ["invalid JSON", "{not json"],
    ["a missing event_id", JSON.stringify({ type: "payment.succeeded", order_id: randomUUID() })],
  ])("400 for %s (correctly signed)", async (_case, raw) => {
    await send(raw).expect(400);
  });
});
