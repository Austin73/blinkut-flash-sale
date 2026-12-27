import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { createServer, IncomingHttpHeaders, Server } from "http";
import Redis from "ioredis";
import { AddressInfo } from "net";
import { Pool } from "pg";
import { EventEnvelope, partitionOf, streamName } from "@app/shared";
import { AppModule } from "../../apps/checkout/src/app.module";
import { PaymentRequester } from "../../apps/checkout/src/payments/payment.requester";
import { createTestDatabase, createTestRedis, redisReady, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

// Fake provider: records calls; answers from `replies` in turn, then 202.
const calls: { headers: IncomingHttpHeaders; body: any }[] = [];
let replies: number[] = [];
function fakeProvider(): Promise<Server> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      calls.push({ headers: req.headers, body: JSON.parse(raw) });
      const status = replies.shift() ?? 202;
      res.writeHead(status, { "content-type": "application/json" }).end('{"payment_id":"pay_1"}');
    });
  });
  return new Promise((resolve) => server.listen(0, () => resolve(server)));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Checkout's own order.created → one call to the provider's API, keyed by order id.
describe("PaymentRequester (order.created → provider)", () => {
  let pool: Pool;
  let redis: Redis;
  let app: INestApplication;
  let provider: Server;
  let requester: PaymentRequester;

  const addOrder = async (status = "PENDING_PAYMENT") => (await pool.query(
    `INSERT INTO checkout.orders (user_id, reservation_id, amount_paise, status, payment_due_at)
     VALUES ('u1', gen_random_uuid(), 19800, $1, now() + interval '60 seconds') RETURNING id`,
    [status])).rows[0].id as string;
  const orderCreated = (orderId: string, eventId = randomUUID()): EventEnvelope => ({
    event_id: eventId, type: "order.created", version: 1, occurred_at: new Date().toISOString(),
    correlation_id: "corr-pay", key: orderId,
    payload: { order_id: orderId, user_id: "u1", amount_paise: 19800 },
  });
  const publish = (e: EventEnvelope) =>
    redis.xadd(streamName("checkout", partitionOf(e.key)), "*", "event", JSON.stringify(e));
  const pending = async (orderId: string) => (await redis.xpending(
    streamName("checkout", partitionOf(orderId)), "checkout-payments") as [number])[0];

  beforeAll(async () => {
    pool = await createTestDatabase();
    provider = await fakeProvider();
    Object.assign(process.env, {
      DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, INVENTORY_URL: "http://127.0.0.1:1",
      PAYMENT_PROVIDER_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
      RELAY_INTERVAL_MS: "0", CONSUMER_INTERVAL_MS: "0", CONSUMER_BACKOFF_MS: "10", CONSUMER_MAX_ATTEMPTS: "3",
    });
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE checkout.orders, checkout.outbox CASCADE");
    redis = await createTestRedis();
    calls.length = 0;
    replies = [];
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await redisReady(app);
    requester = app.get(PaymentRequester);
  });
  afterEach(async () => {
    await app.close();
    redis.disconnect();
  });
  afterAll(async () => {
    provider.close();
    await pool.end();
  });

  it("requests the payment once, with Idempotency-Key = order id, then acks", async () => {
    const orderId = await addOrder();
    await publish(orderCreated(orderId));
    expect(await requester.pollOnce()).toEqual({ applied: 1, skipped: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0].headers["idempotency-key"]).toBe(orderId);
    expect(calls[0].headers["x-correlation-id"]).toBe("corr-pay");
    expect(calls[0].body).toEqual({ order_id: orderId, amount_paise: 19800 });
    expect(await pending(orderId)).toBe(0);
  });

  it("a redelivered event calls again with the same key: the provider's dedupe makes it safe", async () => {
    const orderId = await addOrder();
    const event = orderCreated(orderId);
    await publish(event);
    await publish(event);
    await requester.pollOnce();
    expect(calls.map((c) => c.headers["idempotency-key"])).toEqual([orderId, orderId]);
  });

  it("skips an order that is no longer waiting for payment (e.g. timed out)", async () => {
    const orderId = await addOrder("CANCELLED");
    await publish(orderCreated(orderId));
    expect(await requester.pollOnce()).toEqual({ applied: 0, skipped: 1 });
    expect(calls).toHaveLength(0);
  });

  it("ignores other event types", async () => {
    const orderId = await addOrder();
    await publish({ ...orderCreated(orderId), type: "order.cancelled" });
    expect(await requester.pollOnce()).toEqual({ applied: 0, skipped: 1 });
    expect(calls).toHaveLength(0);
  });

  it("provider 500 twice: backs off and succeeds on the third try", async () => {
    replies = [500, 500];
    const orderId = await addOrder();
    await publish(orderCreated(orderId));
    for (let i = 0; i < 3; i++) {
      await requester.pollOnce();
      await sleep(30); // past the 10 ms, then 20 ms backoff
    }
    expect(calls).toHaveLength(3);
    expect(await pending(orderId)).toBe(0);
  });

  it("provider down for too long: the request goes to checkout-payments.dlq, nothing is lost", async () => {
    replies = [503, 503, 503];
    const orderId = await addOrder();
    await publish(orderCreated(orderId));
    for (let i = 0; i < 4; i++) {
      await requester.pollOnce();
      await sleep(50);
    }
    expect(calls).toHaveLength(3);
    const dlq = await redis.xrange("checkout-payments.dlq", "-", "+");
    expect(dlq).toHaveLength(1);
    expect(dlq[0][1]).toEqual(expect.arrayContaining(["error", "provider answered 503"]));
    expect(await pending(orderId)).toBe(0);
  });
});
