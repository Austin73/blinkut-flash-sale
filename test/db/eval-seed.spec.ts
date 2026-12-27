import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import request from "supertest";
import { AppModule } from "../../apps/inventory/src/app.module";
import { ExpirySweeper } from "../../apps/inventory/src/reserve/expiry.sweeper";
import { createTestDatabase, TEST_DATABASE_URL } from "./db";

// Inventory's half of POST /api/eval/setup. Internal: the gateway never routes /internal/*.
describe("POST /internal/eval/seed", () => {
  let pool: Pool;
  let app: INestApplication;
  const seed = (body: object) =>
    request(app.getHttpServer()).post("/internal/eval/seed").set("X-Correlation-Id", "eval-1").send(body);
  const stock = async () => (await pool.query(
    "SELECT name, price_paise, available, is_flash FROM inventory.stock WHERE product_id = 'hot'")).rows[0];

  beforeAll(async () => {
    pool = await createTestDatabase();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = "redis://127.0.0.1:1";
    process.env.SWEEPER_INTERVAL_MS = "0";
    process.env.RELAY_INTERVAL_MS = "0";
    process.env.EVAL_HOOKS = "true";
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });
  beforeEach(() => pool.query("TRUNCATE inventory.stock, inventory.reservations, inventory.outbox CASCADE"));

  it("seeds the product through ProductService: stock row and both events", async () => {
    await seed({ store_id: "s1", product_id: "hot", stock: 100 }).expect(204);
    expect(await stock()).toEqual({ name: "hot", price_paise: "10000", available: 100, is_flash: true }); // eval products are flash sales
    const { rows } = await pool.query("SELECT type, correlation_id FROM inventory.outbox ORDER BY id");
    expect(rows).toEqual([
      { type: "product.upserted", correlation_id: "eval-1" },
      { type: "stock.changed", correlation_id: "eval-1" },
    ]);
  });

  it("re-seeding cancels old holds without returning their stock, so it never exceeds the new amount", async () => {
    await seed({ store_id: "s1", product_id: "hot", stock: 100 }).expect(204);
    // A previous run left 30 units held; they are long expired.
    await pool.query(`INSERT INTO inventory.reservations
        (user_id, store_id, product_id, qty, price_paise, status, expires_at)
      SELECT 'old' || i, 's1', 'hot', 1, 10000, 'HELD', now() - interval '1 minute'
        FROM generate_series(1, 30) AS i`);

    await seed({ store_id: "s1", product_id: "hot", stock: 50 }).expect(204);
    const { rows: [held] } = await pool.query(
      "SELECT count(*)::int AS n FROM inventory.reservations WHERE status = 'HELD'");
    expect(held.n).toBe(0);

    await app.get(ExpirySweeper).sweepOnce(); // must find nothing to give back
    expect((await stock()).available).toBe(50);
  });

  it("reserves racing a re-seed never leave more units than the seed (available + held = stock)", async () => {
    await seed({ store_id: "s1", product_id: "hot", stock: 1000 }).expect(204);
    const reserve = (i: number) => request(app.getHttpServer()).post("/api/cart/reserve")
      .set("X-User-Id", `u${i}`).send({ store_id: "s1", product_id: "hot", qty: 1 });
    for (let round = 0; round < 10; round++) {
      await Promise.all([
        ...Array.from({ length: 20 }, (_, i) => reserve(i)),
        seed({ store_id: "s1", product_id: "hot", stock: 500 }),
        ...Array.from({ length: 20 }, (_, i) => reserve(i + 20)),
      ]);
      const { rows: [r] } = await pool.query(`SELECT
          (SELECT available FROM inventory.stock WHERE product_id = 'hot') +
          (SELECT coalesce(sum(qty), 0) FROM inventory.reservations
            WHERE product_id = 'hot' AND status = 'HELD') AS total`);
      expect(Number(r.total)).toBe(500);
    }
  });

  it.each([
    ["negative stock", { store_id: "s1", product_id: "hot", stock: -1 }],
    ["fractional stock", { store_id: "s1", product_id: "hot", stock: 1.5 }],
    ["missing product_id", { store_id: "s1", stock: 10 }],
  ])("400 for %s", async (_case, body) => {
    await seed(body).expect(400);
  });

  it("404 when EVAL_HOOKS is not true", async () => {
    process.env.EVAL_HOOKS = "false";
    try {
      await seed({ store_id: "s1", product_id: "hot", stock: 10 }).expect(404);
      expect(await stock()).toBeUndefined();
    } finally {
      process.env.EVAL_HOOKS = "true";
    }
  });
});
