import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import Redis from "ioredis";
import { Pool } from "pg";
import { partitionOf, streamName } from "@app/shared";
import { AppModule } from "../../apps/inventory/src/app.module";
import { ExpirySweeper } from "../../apps/inventory/src/reserve/expiry.sweeper";
import { SagaConsumer } from "../../apps/inventory/src/saga/saga.consumer";
import { createTestDatabase, createTestRedis, redisReady, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

// Inventory's half of the saga: payment.succeeded commits the hold, order.cancelled releases it.
describe("SagaConsumer (checkout events → Inventory)", () => {
  let pool: Pool;
  let redis: Redis;
  let app: INestApplication;
  let saga: SagaConsumer;
  const orderId = () => randomUUID();

  const addHold = async (expiresIn = "120 seconds", status = "HELD") => (await pool.query(
    `INSERT INTO inventory.reservations (user_id, store_id, product_id, qty, price_paise, status, expires_at)
     VALUES ('u1', 's1', 'p1', 2, 9900, $1, now() + $2::interval) RETURNING id`,
    [status, expiresIn])).rows[0].id as string;
  const publish = (type: string, order: string, payload: object) =>
    redis.xadd(streamName("checkout", partitionOf(order)), "*", "event", JSON.stringify({
      event_id: randomUUID(), type, version: 1, occurred_at: new Date().toISOString(),
      correlation_id: "corr-saga", key: order, payload: { order_id: order, ...payload },
    }));
  const state = async (id: string) => {
    const { rows: [r] } = await pool.query("SELECT status FROM inventory.reservations WHERE id = $1", [id]);
    const { rows: [s] } = await pool.query("SELECT available, version FROM inventory.stock");
    return { status: r.status, available: s.available, version: Number(s.version) };
  };
  const events = async () => (await pool.query(
    "SELECT type, key, correlation_id, payload FROM inventory.outbox ORDER BY id")).rows;

  // Redis is emptied once: emptying it between tests would also delete the
  // consumer group, which a running consumer does not recreate (follow-up).
  beforeAll(async () => {
    pool = await createTestDatabase();
    redis = await createTestRedis();
    Object.assign(process.env, {
      DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL,
      SWEEPER_INTERVAL_MS: "0", RELAY_INTERVAL_MS: "0", CONSUMER_INTERVAL_MS: "0",
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await redisReady(app);
    saga = app.get(SagaConsumer);
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
    redis.disconnect();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE inventory.stock, inventory.reservations, inventory.outbox, inventory.processed_events CASCADE");
    await pool.query(`INSERT INTO inventory.stock (store_id, product_id, name, available, price_paise)
                      VALUES ('s1', 'p1', 'Diya set', 8, 9900)`);
  });

  it("payment.succeeded commits the hold: stock unchanged, reservation.committed keyed by order", async () => {
    const id = await addHold();
    const order = orderId();
    await publish("payment.succeeded", order, { reservation_id: id, user_id: "u1" });
    expect(await saga.pollOnce()).toEqual({ applied: 1, skipped: 0 });
    expect(await state(id)).toEqual({ status: "COMMITTED", available: 8, version: 1 });
    expect(await events()).toEqual([{ type: "reservation.committed", key: order, correlation_id: "corr-saga",
      payload: { order_id: order, reservation_id: id } }]);
  });

  it("commits a hold that expired but was not swept yet: the stock was never given back", async () => {
    const id = await addHold("-5 seconds");
    await publish("payment.succeeded", orderId(), { reservation_id: id, user_id: "u1" });
    await saga.pollOnce();
    expect((await state(id)).status).toBe("COMMITTED");
  });

  it.each([
    ["already released", "RELEASED", "u1", "not_held"],
    ["owned by someone else", "HELD", "u2", "owner_mismatch"],
  ])("rejects a commit when the hold is %s: no stock change, commit_rejected", async (_c, status, user, reason) => {
    const id = await addHold("120 seconds", status);
    const order = orderId();
    await publish("payment.succeeded", order, { reservation_id: id, user_id: user });
    await saga.pollOnce();
    expect(await state(id)).toEqual({ status, available: 8, version: 1 });
    expect(await events()).toEqual([expect.objectContaining({ type: "reservation.commit_rejected", key: order,
      payload: { order_id: order, reservation_id: id, reason } })]);
  });

  it("order.cancelled releases the hold: stock back once, stock.changed and reservation.released", async () => {
    const id = await addHold();
    const order = orderId();
    await publish("order.cancelled", order, { reservation_id: id, reason: "payment_failed" });
    await saga.pollOnce();
    expect(await state(id)).toEqual({ status: "RELEASED", available: 10, version: 2 });
    expect((await events()).map((e) => [e.type, e.key])).toEqual([
      ["stock.changed", "s1:p1"], ["reservation.released", order],
    ]);
    expect((await events())[0].payload).toEqual({ store_id: "s1", product_id: "p1", available: 10, stock_version: 2 });
  });

  it("order.cancelled after the sweeper already released it: no-op, stock not returned twice", async () => {
    const id = await addHold("-1 second");
    await app.get(ExpirySweeper).sweepOnce();
    expect((await state(id)).available).toBe(10);
    await publish("order.cancelled", orderId(), { reservation_id: id, reason: "payment_timeout" });
    await saga.pollOnce();
    expect(await state(id)).toEqual({ status: "RELEASED", available: 10, version: 2 });
  });

  it("a redelivered event (same event_id) has no second effect", async () => {
    const id = await addHold();
    const order = orderId();
    const entry = JSON.stringify({ event_id: randomUUID(), type: "order.cancelled", version: 1,
      occurred_at: new Date().toISOString(), correlation_id: "c", key: order,
      payload: { order_id: order, reservation_id: id } });
    const stream = streamName("checkout", partitionOf(order));
    await redis.xadd(stream, "*", "event", entry);
    await redis.xadd(stream, "*", "event", entry);
    expect(await saga.pollOnce()).toEqual({ applied: 1, skipped: 1 });
    expect((await state(id)).available).toBe(10);
  });

  it("commit racing the sweeper at expiry: committed or released, never both, stock always balances", async () => {
    for (let round = 0; round < 30; round++) {
      await pool.query("TRUNCATE inventory.reservations, inventory.outbox, inventory.processed_events");
      await pool.query("UPDATE inventory.stock SET available = 8, version = 0");
      const id = await addHold(`${round % 10} milliseconds`);
      await publish("payment.succeeded", orderId(), { reservation_id: id, user_id: "u1" });
      await Promise.all([saga.pollOnce(), app.get(ExpirySweeper).sweepOnce()]);
      await app.get(ExpirySweeper).sweepOnce(); // whatever the race left expired is released now
      const s = await state(id);
      const types = (await events()).map((e) => e.type).filter((t) => t.startsWith("reservation.commit"));
      if (s.status === "COMMITTED") expect([s.available, types]).toEqual([8, ["reservation.committed"]]);
      else expect([s.status, s.available, types]).toEqual(["RELEASED", 10, ["reservation.commit_rejected"]]);
    }
  });
});
