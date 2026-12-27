import { requestContext } from "@app/shared";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { createHmac, randomUUID } from "crypto";
import { createServer, Server } from "http";
import { AddressInfo } from "net";
import request from "supertest";
import { AppModule } from "../../apps/payment-mock/src/app.module";
import { createTestRedis, redisReady, TEST_REDIS_URL } from "./db";

const SECRET = "whsec_test";

// Our side of the webhook: records each delivery; fails the first `failFirst`.
interface Delivery { at: number; raw: string; body: any; signature: string; correlationId?: string }
let deliveries: Delivery[] = [];
let failFirst = 0;
function receiver(): Promise<Server> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      deliveries.push({ at: Date.now(), raw, body: JSON.parse(raw), signature: String(req.headers["x-signature"]),
        correlationId: req.headers["x-correlation-id"] as string | undefined });
      res.writeHead(failFirst-- > 0 ? 500 : 200).end();
    });
  });
  return new Promise((resolve) => server.listen(0, () => resolve(server)));
}
const waitFor = async (n: number, ms = 3000) => {
  const end = Date.now() + ms;
  while (deliveries.length < n && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 100)); // and nothing extra arrives
  return deliveries;
};

describe("payment-mock provider", () => {
  let app: INestApplication;
  let hook: Server;
  const rates = (fail: number, duplicate = 0, late = 0) =>
    Object.assign(process.env, {
      PAYMENT_FAIL_RATE: String(fail), PAYMENT_DUPLICATE_RATE: String(duplicate), PAYMENT_LATE_RATE: String(late),
    });
  const pay = (orderId: string, key: string | null = orderId, amount = 19800) => {
    const req = request(app.getHttpServer()).post("/v1/payments");
    return (key === null ? req : req.set("Idempotency-Key", key)).send({ order_id: orderId, amount_paise: amount });
  };
  const refund = (orderId: string) =>
    request(app.getHttpServer()).post("/v1/refunds").set("Idempotency-Key", orderId).send({ order_id: orderId });

  async function start() {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.use(requestContext()); // as in main.ts
    await app.init();
    await redisReady(app);
  }

  beforeAll(async () => {
    hook = await receiver();
    Object.assign(process.env, {
      REDIS_URL: TEST_REDIS_URL, DATABASE_URL: "postgres://nobody@127.0.0.1:1/none",
      PAYMENT_WEBHOOK_SECRET: SECRET, WEBHOOK_URL: `http://127.0.0.1:${(hook.address() as AddressInfo).port}/hook`,
      PAYMENT_MIN_DELAY_MS: "0", PAYMENT_MAX_DELAY_MS: "50", PAYMENT_LATE_DELAY_MS: "400",
      PAYMENT_RETRY_BASE_MS: "20",
    });
  });
  beforeEach(async () => {
    (await createTestRedis()).disconnect(); // empty Redis test db
    deliveries = [];
    failFirst = 0;
  });
  afterEach(() => app.close()); // also cancels webhooks still scheduled
  afterAll(() => hook.close());

  it("accepts a payment and sends one signed payment.succeeded webhook", async () => {
    rates(0);
    await start();
    const orderId = randomUUID();
    const res = await pay(orderId).expect(202);
    expect(res.body.payment_id).toEqual(expect.any(String));

    const [d] = await waitFor(1);
    expect(deliveries).toHaveLength(1);
    expect(d.body).toEqual({
      event_id: expect.any(String), type: "payment.succeeded",
      order_id: orderId, payment_id: res.body.payment_id, amount_paise: 19800,
    });
    // The brief's format: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(d.signature)!;
    expect(v1).toBe(createHmac("sha256", SECRET).update(`${t}.${d.raw}`).digest("hex"));
    expect(Math.abs(Number(t) - Date.now() / 1000)).toBeLessThan(5);
  });

  it("is idempotent on order_id: a repeated call charges once and sends no new webhooks", async () => {
    rates(0);
    await start();
    const orderId = randomUUID();
    const replies = await Promise.all([pay(orderId), pay(orderId), pay(orderId)]);
    expect(new Set(replies.map((r) => r.body.payment_id)).size).toBe(1);
    expect(await waitFor(1)).toHaveLength(1);
    expect((await pay(orderId).expect(202)).body.payment_id).toBe(replies[0].body.payment_id);
    expect(await waitFor(1)).toHaveLength(1);
  });

  it("fail rate 1: payment.failed", async () => {
    rates(1);
    await start();
    await pay(randomUUID()).expect(202);
    expect((await waitFor(1))[0].body.type).toBe("payment.failed");
  });

  it("duplicate rate 1: the same event (same event_id) is delivered twice", async () => {
    rates(0, 1);
    await start();
    await pay(randomUUID()).expect(202);
    const [a, b] = await waitFor(2);
    expect(deliveries).toHaveLength(2);
    expect(b.body).toEqual(a.body);
  });

  it("late rate 1: the webhook arrives only after the late delay", async () => {
    rates(0, 0, 1);
    await start();
    const sent = Date.now();
    await pay(randomUUID()).expect(202);
    const [d] = await waitFor(1);
    expect(d.at - sent).toBeGreaterThanOrEqual(400);
  });

  it("retries a webhook we answered with 500, and the signature stays valid", async () => {
    rates(0);
    await start();
    failFirst = 2;
    await pay(randomUUID()).expect(202);
    const all = await waitFor(3);
    expect(all).toHaveLength(3);
    expect(new Set(all.map((d) => d.body.event_id)).size).toBe(1);
    for (const d of all) {
      const [, t, v1] = /^t=(\d+),v1=(\w+)$/.exec(d.signature)!;
      expect(v1).toBe(createHmac("sha256", SECRET).update(`${t}.${d.raw}`).digest("hex"));
    }
  });

  it("refunds a succeeded payment once, with a refund.succeeded webhook", async () => {
    rates(0);
    await start();
    const orderId = randomUUID();
    const { body: { payment_id } } = await pay(orderId).expect(202);
    await waitFor(1);
    const first = await refund(orderId).expect(202);
    expect((await refund(orderId).expect(202)).body.refund_id).toBe(first.body.refund_id);
    const all = await waitFor(2);
    expect(all).toHaveLength(2);
    expect(all[1].body).toEqual({
      event_id: expect.any(String), type: "refund.succeeded", order_id: orderId,
      payment_id, refund_id: first.body.refund_id, amount_paise: 19800,
    });
  });

  it("echoes our X-Correlation-Id on its webhooks, retries included (like provider metadata)", async () => {
    rates(0);
    failFirst = 1;
    await start();
    await pay(randomUUID()).set("X-Correlation-Id", "corr-pay").expect(202);
    const ds = await waitFor(2);
    expect(ds.map((d) => d.correlationId)).toEqual(["corr-pay", "corr-pay"]);
  });

  it("refund: 404 for an unknown order, 409 for a failed payment", async () => {
    rates(1);
    await start();
    await refund(randomUUID()).expect(404);
    const orderId = randomUUID();
    await pay(orderId).expect(202);
    await refund(orderId).expect(409);
  });

  it.each([
    ["no Idempotency-Key", null, 19800],
    ["a key other than the order_id", "other", 19800],
    ["a negative amount", undefined, -1],
    ["a fractional amount", undefined, 1.5],
  ])("400 for %s", async (_case, key, amount) => {
    rates(0);
    await start();
    const orderId = randomUUID();
    await pay(orderId, key === undefined ? orderId : key, amount).expect(400);
    expect(await waitFor(0)).toHaveLength(0);
  });
});
