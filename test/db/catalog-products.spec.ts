import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import request from "supertest";
import { AppModule } from "../../apps/catalog/src/app.module";
import { createTestDatabase, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

describe("GET /api/stores/:storeId/products", () => {
  let pool: Pool;
  let app: INestApplication;

  beforeAll(async () => {
    pool = await createTestDatabase();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.CONSUMER_INTERVAL_MS = "0";
    // Deliberately no INVENTORY_URL: Catalog answers from its read model only.
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await pool.query(`INSERT INTO catalog.products
        (store_id, product_id, name, price_paise, is_flash, available, stock_version) VALUES
        ('s1', 'p2', 'Rangoli colours', 4900, false, 100, 3),
        ('s1', 'p1', 'Diya set', 9900, true, 0, 7),
        ('s2', 'p1', 'Diya set', 9900, false, 12, 1)`);
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it("lists one store's products from the read model, sorted by name", async () => {
    const res = await request(app.getHttpServer()).get("/api/stores/s1/products").expect(200);
    expect(res.body).toEqual([
      { product_id: "p1", name: "Diya set", price_paise: 9900, is_flash: true, available: 0 },
      { product_id: "p2", name: "Rangoli colours", price_paise: 4900, is_flash: false, available: 100 },
    ]);
  });

  it("returns an empty list for a store with no products", async () => {
    await request(app.getHttpServer()).get("/api/stores/nowhere/products").expect(200, []);
  });
});
