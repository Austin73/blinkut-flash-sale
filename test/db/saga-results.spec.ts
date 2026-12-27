import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { createServer, IncomingHttpHeaders, Server } from "http";
import Redis from "ioredis";
import { AddressInfo } from "net";
import { Pool } from "pg";
import { partitionOf, streamName } from "@app/shared";
import { AppModule } from "../../apps/checkout/src/app.module";
import { RefundRequester } from "../../apps/checkout/src/payments/refund.requester";
import { SagaResultConsumer } from "../../apps/checkout/src/saga/saga-result.consumer";
import { createTestDatabase, createTestRedis, redisReady, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

// Fake provider: records calls; answers from `replies` in turn, then 202.
const calls: { url?: string; headers: IncomingHttpHeaders; body: any }[] = [];
let replies: number[] = [];
function fakeProvider(): Promise<Server> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      calls.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
      res.writeHead(replies.shift() ?? 202, { "content-type": "application/json" }).end('{"refund_id":"re_1"}');
    });
  });
  return new Promise((resolve) => server.listen(0, () => resolve(server)));
}

// Checkout finishes the saga from Inventory's answers, and refunds when told to.
describe("Checkout saga results and refunds", () => {
  let pool: Pool;
  let redis: Redis;
  let app: INestApplication;
  let provider: Server;
  let results: SagaResultConsumer;
  let refunds: RefundRequester;

  const addOrder = async (status = "CONFIRMING", refund: string | null = null) => (await pool.query(
    `INSERT INTO checkout.orders (user_id, reservation_id, amount_paise, status, refund_status, payment_due_at)
     VALUES ('u1', gen_random_uuid(), 19800, $1, $2, now() + interval '60 seconds')
     RETURNING id, reservation_id`, [status, refund])).rows[0] as { id: string; reservation_id: string };
  const publish = (producer: string, type: string, orderId: string, payload: object) =>
    redis.xadd(streamName(producer, partitionOf(orderId)), "*", "event", JSON.stringify({
      event_id: randomUUID(), type, version: 1, occurred_at: new Date().toISOString(),
      correlation_id: "corr-res", key: orderId, payload: { order_id: orderId, ...payload },
    }));
  const order = async (id: string) =>
    (await pool.query("SELECT status, refund_status FROM checkout.orders WHERE id = $1", [id])).rows[0];
  const outbox = async () => (await pool.query("SELECT type, key, payload FROM checkout.outbox ORDER BY id")).rows;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  beforeAll(async () => {
    pool = await createTestDatabase();
    redis = await createTestRedis(); // once: emptying it later would drop the consumer groups
    provider = await fakeProvider();
    Object.assign(process.env, {
      DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, INVENTORY_URL: "http://127.0.0.1:1",
      PAYMENT_PROVIDER_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
      RELAY_INTERVAL_MS: "0", CONSUMER_INTERVAL_MS: "0", CONSUMER_BACKOFF_MS: "10",
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await redisReady(app);
    results = app.get(SagaResultConsumer);
    refunds = app.get(RefundRequester);
  });
  afterAll(async () => {
    await app.close();
    provider.close();
    redis.disconnect();
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE checkout.orders, checkout.outbox, checkout.processed_events CASCADE");
    calls.length = 0;
    replies = [];
  });

  it("reservation.committed: CONFIRMED, and order.confirmed", async () => {
    const o = await addOrder();
    await publish("inventory", "reservation.committed", o.id, { reservation_id: o.reservation_id });
    expect(await results.pollOnce()).toEqual({ applied: 1, skipped: 0 });
    expect((await order(o.id)).status).toBe("CONFIRMED");
    expect(await outbox()).toEqual([{ type: "order.confirmed", key: o.id,
      payload: { order_id: o.id, user_id: "u1", amount_paise: 19800 } }]);
  });

  it("reservation.commit_rejected: CANCELLED with a refund requested, and order.cancelled", async () => {
    const o = await addOrder();
    await publish("inventory", "reservation.commit_rejected", o.id,
      { reservation_id: o.reservation_id, reason: "not_held" });
    await results.pollOnce();
    expect(await order(o.id)).toEqual({ status: "CANCELLED", refund_status: "REQUESTED" });
    expect(await outbox()).toEqual([
      { type: "refund.requested", key: o.id, payload: { order_id: o.id, amount_paise: 19800 } },
      { type: "order.cancelled", key: o.id,
        payload: { order_id: o.id, user_id: "u1", reservation_id: o.reservation_id, reason: "commit_rejected" } },
    ]);
  });

  it("results only move an order that is CONFIRMING: late or repeated results have no effect", async () => {
    const done = await addOrder("CONFIRMED");
    const cancelled = await addOrder("CANCELLED");
    const twice = await addOrder();
    await publish("inventory", "reservation.commit_rejected", done.id, { reservation_id: done.reservation_id });
    await publish("inventory", "reservation.committed", cancelled.id, { reservation_id: cancelled.reservation_id });
    await publish("inventory", "reservation.commit_rejected", twice.id, { reservation_id: twice.reservation_id });
    await publish("inventory", "reservation.commit_rejected", twice.id, { reservation_id: twice.reservation_id });
    await results.pollOnce();
    expect((await order(done.id)).status).toBe("CONFIRMED");
    expect((await order(cancelled.id)).status).toBe("CANCELLED");
    expect((await outbox()).filter((e) => e.type === "refund.requested").map((e) => e.key)).toEqual([twice.id]);
  });

  it("ignores Inventory's other events", async () => {
    const o = await addOrder();
    await publish("inventory", "stock.changed", o.id, {});
    expect(await results.pollOnce()).toEqual({ applied: 0, skipped: 1 });
  });

  it("refund.requested: calls the provider's refund API with Idempotency-Key = order id", async () => {
    const o = await addOrder("CANCELLED", "REQUESTED");
    await publish("checkout", "refund.requested", o.id, { amount_paise: 19800 });
    expect(await refunds.pollOnce()).toEqual({ applied: 1, skipped: 0 });
    expect(calls).toEqual([{ url: "/v1/refunds", headers: expect.objectContaining({
      "idempotency-key": o.id, "x-correlation-id": "corr-res" }), body: { order_id: o.id } }]);
  });

  it("skips a refund that is already DONE", async () => {
    const o = await addOrder("CANCELLED", "DONE");
    await publish("checkout", "refund.requested", o.id, { amount_paise: 19800 });
    expect(await refunds.pollOnce()).toEqual({ applied: 0, skipped: 1 });
    expect(calls).toHaveLength(0);
  });

  it("retries the refund when the provider fails", async () => {
    replies = [503];
    const o = await addOrder("CANCELLED", "REQUESTED");
    await publish("checkout", "refund.requested", o.id, { amount_paise: 19800 });
    await refunds.pollOnce();
    await sleep(30);
    await refunds.pollOnce();
    expect(calls).toHaveLength(2);
    expect(await refunds.pollOnce()).toEqual({ applied: 0, skipped: 0 }); // acked: nothing left
  });
});
