import { INestApplication, Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import Redis from "ioredis";
import { Pool } from "pg";
import { partitionOf, streamName } from "@app/shared";
import { AppModule } from "../../apps/notification/src/app.module";
import { NotificationConsumer } from "../../apps/notification/src/notification.consumer";
import { createTestDatabase, createTestRedis, redisReady, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

// Tells the customer how their order ended. At most one message per (order, kind).
describe("NotificationConsumer", () => {
  let pool: Pool;
  let redis: Redis;
  let app: INestApplication;
  let consumer: NotificationConsumer;
  let sent: jest.SpyInstance;

  const publish = (type: string, orderId: string, payload: object) =>
    redis.xadd(streamName("checkout", partitionOf(orderId)), "*", "event", JSON.stringify({
      event_id: randomUUID(), type, version: 1, occurred_at: new Date().toISOString(),
      correlation_id: "corr-n", key: orderId, payload: { order_id: orderId, ...payload },
    }));
  const messages = () => sent.mock.calls.map(([fields]) => fields); // an object: the JSON logger turns it into fields

  beforeAll(async () => {
    pool = await createTestDatabase();
    redis = await createTestRedis(); // once: emptying it later would drop the consumer group
    Object.assign(process.env, { DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, CONSUMER_INTERVAL_MS: "0" });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await redisReady(app);
    consumer = app.get(NotificationConsumer);
    await consumer.pollOnce(); // its group starts at "$": create it before publishing
  });
  afterAll(async () => {
    await app.close();
    redis.disconnect();
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE notification.sent, notification.processed_events");
    sent = jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
  });
  afterEach(() => sent.mockRestore());

  it("notifies on order.confirmed and order.cancelled (with the reason), recording each", async () => {
    const a = randomUUID();
    const b = randomUUID();
    await publish("order.confirmed", a, { user_id: "u1", amount_paise: 19800 });
    await publish("order.cancelled", b, { user_id: "u2", reservation_id: randomUUID(), reason: "payment_timeout" });
    expect(await consumer.pollOnce()).toEqual({ applied: 2, skipped: 0 });
    expect(messages()).toEqual(expect.arrayContaining([
      { notification: "order.confirmed", order_id: a, user_id: "u1", correlation_id: "corr-n" },
      { notification: "order.cancelled", order_id: b, user_id: "u2", reason: "payment_timeout", correlation_id: "corr-n" },
    ]));
    const { rows } = await pool.query("SELECT order_id, kind FROM notification.sent ORDER BY kind");
    expect(rows).toEqual([{ order_id: b, kind: "order.cancelled" }, { order_id: a, kind: "order.confirmed" }]);
  });

  it("never sends the same kind twice for one order, even from two different events", async () => {
    const id = randomUUID();
    await publish("order.confirmed", id, { user_id: "u1" });
    await publish("order.confirmed", id, { user_id: "u1" }); // new event_id: dedupe on (order, kind)
    await consumer.pollOnce();
    expect(messages()).toHaveLength(1);
  });

  it("ignores other events", async () => {
    await publish("order.created", randomUUID(), { user_id: "u1" });
    expect(await consumer.pollOnce()).toEqual({ applied: 0, skipped: 1 });
    expect(messages()).toHaveLength(0);
  });
});
