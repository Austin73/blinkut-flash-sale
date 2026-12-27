import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import Redis from "ioredis";
import { Pool } from "pg";
import request from "supertest";
import { metrics } from "@app/shared";
import { AppModule as CheckoutModule } from "../../apps/checkout/src/app.module";
import { AppModule as InventoryModule } from "../../apps/inventory/src/app.module";
import { OutboxRelay } from "../../apps/inventory/src/outbox/outbox.relay";
import { CheckoutRelay } from "../../apps/checkout/src/outbox/checkout.relay";
import { createTestDatabase, createTestRedis, redisReady, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

async function value(name: string, labels: string[] = []): Promise<number | undefined> {
  const line = (await metrics.metrics()).split("\n")
    .find((l) => (l.startsWith(`${name}{`) || l.startsWith(`${name} `)) && labels.every((x) => l.includes(x)));
  return line === undefined ? undefined : Number(line.split(" ").pop());
}

describe("business metrics", () => {
  let pool: Pool;
  let redis: Redis;
  beforeAll(async () => {
    pool = await createTestDatabase();
    redis = await createTestRedis();
    Object.assign(process.env, {
      DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, SWEEPER_INTERVAL_MS: "0", RELAY_INTERVAL_MS: "0",
      CONSUMER_INTERVAL_MS: "0", PAYMENT_SWEEP_INTERVAL_MS: "0", INVENTORY_URL: "http://127.0.0.1:1",
      PAYMENT_PROVIDER_URL: "http://127.0.0.1:1", PAYMENT_WEBHOOK_SECRET: "s",
    });
  });
  afterAll(async () => {
    redis.disconnect();
    await pool.end();
  });

  it("Inventory counts reserve outcomes, telling the kinds of 409 and 429 apart", async () => {
    const app: INestApplication = (await Test.createTestingModule({ imports: [InventoryModule] }).compile()).createNestApplication();
    await app.init();
    await redisReady(app);
    try {
      await pool.query("TRUNCATE inventory.stock, inventory.reservations, inventory.outbox CASCADE");
      await pool.query(`INSERT INTO inventory.stock (store_id, product_id, name, available, price_paise) VALUES ('s1', 'p1', 'x', 1, 100)`);
      const reserve = (product = "p1") => request(app.getHttpServer()).post("/api/cart/reserve")
        .set("X-User-Id", "u1").send({ store_id: "s1", product_id: product, qty: 1 });
      const before = async (o: string) => (await value("reserve_outcomes_total", [`outcome="${o}"`])) ?? 0;
      // Every outcome exists from start-up at 0: a counter first seen at 100 has no rate in Prometheus.
      for (const o of ["reserved", "sold_out", "sold_out_cached", "waiting_room", "overloaded", "not_found"]) {
        expect(await value("reserve_outcomes_total", [`outcome="${o}"`])).toEqual(expect.any(Number));
      }
      const b = { reserved: await before("reserved"), cached: await before("sold_out_cached"), nf: await before("not_found") };
      await reserve().expect(201); // takes the last unit: sets the sold-out flag
      await reserve().expect(409); // answered from the flag
      await reserve("nope").expect(404);
      expect(await value("reserve_outcomes_total", ['outcome="reserved"'])).toBe(b.reserved + 1);
      expect(await value("reserve_outcomes_total", ['outcome="sold_out_cached"'])).toBe(b.cached + 1);
      expect(await value("reserve_outcomes_total", ['outcome="not_found"'])).toBe(b.nf + 1);
    } finally {
      await app.get(OutboxRelay).onModuleDestroy();
      await app.close();
    }
  });

  it("Checkout reports orders by status and the age of the oldest overdue unpaid order", async () => {
    const app: INestApplication = (await Test.createTestingModule({ imports: [CheckoutModule] }).compile()).createNestApplication();
    await app.init();
    await redisReady(app);
    try {
      await pool.query("TRUNCATE checkout.orders CASCADE");
      const order = (status: string, due: string) => pool.query(
        `INSERT INTO checkout.orders (user_id, reservation_id, amount_paise, status, payment_due_at)
         VALUES ('u1', gen_random_uuid(), 100, $1, now() + $2::interval)`, [status, due]);
      await order("PENDING_PAYMENT", "30 seconds"); // not due yet
      expect(await value("orders_oldest_overdue_seconds")).toBe(0);
      await order("PENDING_PAYMENT", "-20 seconds"); // overdue: the sweeper should have taken it
      await order("CONFIRMED", "-1 hour");
      await order("CANCELLED", "-2 hours"); // final orders are never "overdue"
      expect(await value("orders", ['status="PENDING_PAYMENT"'])).toBe(2);
      expect(await value("orders", ['status="CONFIRMED"'])).toBe(1);
      const overdue = await value("orders_oldest_overdue_seconds");
      expect(overdue).toBeGreaterThanOrEqual(19);
      expect(overdue).toBeLessThan(60);
    } finally {
      await app.get(CheckoutRelay).onModuleDestroy();
      await app.close();
    }
  });
});
