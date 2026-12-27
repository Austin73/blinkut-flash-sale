import { Pool } from "pg";
import { createTestDatabase } from "./db";

describe("inventory schema: price", () => {
  let pool: Pool;
  beforeAll(async () => (pool = await createTestDatabase()));
  afterAll(() => pool.end());

  it("requires a price on stock", async () => {
    await expect(pool.query(
      "INSERT INTO inventory.stock (store_id, product_id, name, available) VALUES ('s1','p1','Diya',5)",
    )).rejects.toThrow(/price_paise/);
  });

  it("requires a product name", async () => {
    await expect(pool.query(
      "INSERT INTO inventory.stock (store_id, product_id, available, price_paise) VALUES ('s1','p1',5,9900)",
    )).rejects.toThrow(/"name"/);
  });

  it("rejects a negative price", async () => {
    await expect(pool.query(
      "INSERT INTO inventory.stock (store_id, product_id, name, available, price_paise) VALUES ('s1','p1','Diya',5,-1)",
    )).rejects.toThrow(/check constraint/);
  });

  it("snapshots the price on the reservation", async () => {
    await pool.query(
      "INSERT INTO inventory.stock (store_id, product_id, name, available, price_paise) VALUES ('s1','p2','Diya',5,9900)",
    );
    await expect(pool.query(
      `INSERT INTO inventory.reservations (user_id, store_id, product_id, qty, expires_at)
       VALUES ('u1','s1','p2',1, now() + interval '2 minutes')`,
    )).rejects.toThrow(/price_paise/);
  });
});
