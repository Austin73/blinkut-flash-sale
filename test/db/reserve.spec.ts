import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import request from "supertest";
import { AppModule } from "../../apps/inventory/src/app.module";
import { createTestDatabase, TEST_DATABASE_URL } from "./db";

describe("POST /api/cart/reserve", () => {
  let pool: Pool;
  let app: INestApplication;
  const reserve = (body: object, userId: string | null = "u1") => {
    const req = request(app.getHttpServer()).post("/api/cart/reserve")
      .set("X-Correlation-Id", "corr-1");
    return userId ? req.set("X-User-Id", userId).send(body) : req.send(body);
  };
  const stock = async () =>
    (await pool.query("SELECT available, version FROM inventory.stock WHERE product_id = 'p1'")).rows[0];
  const count = async (table: string) =>
    Number((await pool.query(`SELECT count(*) FROM inventory.${table}`)).rows[0].count);

  beforeAll(async () => {
    pool = await createTestDatabase();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = "redis://127.0.0.1:1"; // not used by reserve yet
    process.env.RESERVATION_TTL_SECONDS = "120";
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE inventory.stock, inventory.reservations, inventory.outbox CASCADE");
    await pool.query(`INSERT INTO inventory.stock (store_id, product_id, name, available, price_paise)
                      VALUES ('s1', 'p1', 'Diya set', 5, 9900)`);
  });

  it("reserves: decrements stock, holds a priced reservation and writes stock.changed", async () => {
    const res = await reserve({ store_id: "s1", product_id: "p1", qty: 2 }).expect(201);
    expect(res.body).toEqual({ reservation_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });

    expect(await stock()).toEqual({ available: 3, version: "2" });
    const { rows: [r] } = await pool.query(
      `SELECT user_id, qty, price_paise, status,
              extract(epoch FROM expires_at - now())::int AS ttl
         FROM inventory.reservations WHERE id = $1`, [res.body.reservation_id]);
    expect(r).toMatchObject({ user_id: "u1", qty: 2, price_paise: "9900", status: "HELD" });
    expect(r.ttl).toBeGreaterThan(110);
    expect(r.ttl).toBeLessThanOrEqual(120);

    const { rows: [e] } = await pool.query("SELECT type, key, correlation_id, payload FROM inventory.outbox");
    expect(e).toEqual({
      type: "stock.changed", key: "s1:p1", correlation_id: "corr-1",
      payload: { store_id: "s1", product_id: "p1", available: 3, stock_version: 2 },
    });
  });

  it("409 when not enough stock, and changes nothing", async () => {
    await reserve({ store_id: "s1", product_id: "p1", qty: 6 }).expect(409);
    expect(await stock()).toEqual({ available: 5, version: "1" });
    expect(await count("reservations")).toBe(0);
    expect(await count("outbox")).toBe(0);
  });

  it("404 for a product the store does not stock", async () => {
    await reserve({ store_id: "s1", product_id: "nope", qty: 1 }).expect(404);
  });

  it.each([
    ["qty 0", { store_id: "s1", product_id: "p1", qty: 0 }],
    ["qty over the cap of 10", { store_id: "s1", product_id: "p1", qty: 11 }],
    ["fractional qty", { store_id: "s1", product_id: "p1", qty: 1.5 }],
    ["qty as a string", { store_id: "s1", product_id: "p1", qty: "2" }],
    ["missing store_id", { product_id: "p1", qty: 1 }],
    ["empty product_id", { store_id: "s1", product_id: "", qty: 1 }],
  ])("400 for %s", async (_case, body) => {
    await reserve(body).expect(400);
    expect(await count("reservations")).toBe(0);
  });

  it("401 without X-User-Id", async () => {
    await reserve({ store_id: "s1", product_id: "p1", qty: 1 }, null).expect(401);
  });
});
