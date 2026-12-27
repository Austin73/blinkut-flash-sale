import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import { AppModule } from "../../apps/inventory/src/app.module";
import { ExpirySweeper } from "../../apps/inventory/src/reserve/expiry.sweeper";
import { createTestDatabase, TEST_DATABASE_URL } from "./db";

describe("expiry sweeper", () => {
  let pool: Pool;
  let app: INestApplication;
  let sweeper: ExpirySweeper;

  beforeAll(async () => {
    pool = await createTestDatabase();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = "redis://127.0.0.1:1";
    process.env.PG_POOL_MAX = "20";
    process.env.SWEEPER_INTERVAL_MS = "0"; // timer off: tests call sweepOnce() themselves
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    sweeper = app.get(ExpirySweeper);
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });
  beforeEach(() =>
    pool.query("TRUNCATE inventory.stock, inventory.reservations, inventory.outbox CASCADE"));

  const addStock = (product: string, available: number) =>
    pool.query(`INSERT INTO inventory.stock (store_id, product_id, name, available, price_paise)
                VALUES ('s1', $1, 'Item', $2, 9900)`, [product, available]);
  // n reservations of qty each; expiresIn is in seconds (negative = already expired).
  const hold = (product: string, n: number, qty: number, expiresIn: number, status = "HELD") =>
    pool.query(`INSERT INTO inventory.reservations
                  (user_id, store_id, product_id, qty, price_paise, status, expires_at)
                SELECT 'u' || i, 's1', $1, $2, 9900, $3, now() + make_interval(secs => $4)
                  FROM generate_series(1, $5) AS i`, [product, qty, status, expiresIn, n]);
  const stockOf = async (product: string) => (await pool.query(
    "SELECT available, version FROM inventory.stock WHERE product_id = $1", [product])).rows[0];
  const events = async (type: string) => (await pool.query(
    "SELECT key, payload FROM inventory.outbox WHERE type = $1 ORDER BY id", [type])).rows;

  it("releases an expired hold: stock back, version bumped, both events written", async () => {
    await addStock("p1", 8);
    await hold("p1", 1, 2, -1);

    expect(await sweeper.sweepOnce()).toBe(1);

    const { rows: [r] } = await pool.query("SELECT id, status FROM inventory.reservations");
    expect(r.status).toBe("RELEASED");
    expect(await stockOf("p1")).toEqual({ available: 10, version: "2" });
    expect(await events("stock.changed")).toEqual([{ key: "s1:p1",
      payload: { store_id: "s1", product_id: "p1", available: 10, stock_version: 2 } }]);
    expect(await events("reservation.expired")).toEqual([{ key: "s1:p1",
      payload: { reservation_id: r.id } }]);
  });

  it("leaves unexpired and committed reservations alone", async () => {
    await addStock("p1", 0);
    await hold("p1", 1, 1, 60); // still within its TTL
    await hold("p1", 1, 1, -60, "COMMITTED"); // paid: must never come back

    expect(await sweeper.sweepOnce()).toBe(0);
    expect(await stockOf("p1")).toEqual({ available: 0, version: "1" });
    expect(await events("stock.changed")).toEqual([]);
  });

  it("parallel sweepers (like several Inventory instances) release each hold exactly once", async () => {
    await addStock("p1", 0);
    await addStock("p2", 0);
    await hold("p1", 30, 1, -5);
    await hold("p2", 20, 2, -5);

    const released = await Promise.all(Array.from({ length: 5 }, () => sweeper.sweepOnce()));
    expect(released.reduce((a, b) => a + b, 0)).toBe(50);

    expect((await stockOf("p1")).available).toBe(30);
    expect((await stockOf("p2")).available).toBe(40);
    const expired = await events("reservation.expired");
    expect(new Set(expired.map((e) => e.payload.reservation_id)).size).toBe(50);
    expect(expired).toHaveLength(50);
  });
});
