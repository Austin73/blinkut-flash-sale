import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import request from "supertest";
import { AppModule } from "../../apps/inventory/src/app.module";
import { createTestDatabase, TEST_DATABASE_URL } from "./db";

// M2: one product at one store is hammered; it must never oversell.
describe("reserve under concurrency (zero oversell)", () => {
  let pool: Pool;
  let app: INestApplication;
  let url: string;

  beforeAll(async () => {
    pool = await createTestDatabase();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = "redis://127.0.0.1:1";
    process.env.PG_POOL_MAX = "50"; // many transactions really in flight at once
    process.env.MAX_POOL_WAITING = "100000"; // no shedding: this tests the DB guarantee at full contention
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0); // one real listening server for all requests
    url = await app.getUrl();
  });
  afterAll(async () => {
    delete process.env.MAX_POOL_WAITING;
    await app.close();
    await pool.end();
  });

  async function seed(available: number) {
    await pool.query("TRUNCATE inventory.stock, inventory.reservations, inventory.outbox CASCADE");
    await pool.query(`INSERT INTO inventory.stock (store_id, product_id, name, available, price_paise)
                      VALUES ('s1', 'hot', 'Hot item', $1, 9900)`, [available]);
  }

  // Fire every request at once and count status codes.
  async function hammer(requests: number, qty: number) {
    const statuses = await Promise.all(
      Array.from({ length: requests }, (_, i) =>
        request(url).post("/api/cart/reserve").set("X-User-Id", `u${i}`)
          .send({ store_id: "s1", product_id: "hot", qty }).then((res) => res.status),
      ),
    );
    const counts: Record<number, number> = {};
    for (const s of statuses) counts[s] = (counts[s] ?? 0) + 1;
    return counts;
  }

  it("200 buyers, 10 units: exactly 10 succeed and the books balance", async () => {
    await seed(10);
    expect(await hammer(200, 1)).toEqual({ 201: 10, 409: 190 }); // and no 500s

    const { rows: [stock] } = await pool.query("SELECT available, version FROM inventory.stock");
    expect(stock).toEqual({ available: 0, version: "11" });

    const { rows: [held] } = await pool.query(
      "SELECT count(*)::int AS n, sum(qty)::int AS units FROM inventory.reservations WHERE status = 'HELD'");
    expect(held).toEqual({ n: 10, units: 10 });

    // One event per successful reserve, versions 2..11 with no gap or duplicate,
    // and each event's absolute stock matches its version.
    const { rows: events } = await pool.query(
      "SELECT payload FROM inventory.outbox ORDER BY (payload->>'stock_version')::int");
    expect(events.map((e) => e.payload.stock_version)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    for (const { payload } of events) expect(payload.available).toBe(11 - payload.stock_version);
  });

  it("qty 3 against 10 units: 3 succeed, 1 unit left, never negative", async () => {
    await seed(10);
    expect(await hammer(100, 3)).toEqual({ 201: 3, 409: 97 });
    const { rows: [stock] } = await pool.query("SELECT available FROM inventory.stock");
    expect(stock.available).toBe(1);
  });
});
