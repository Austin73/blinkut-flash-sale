import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import { AppModule } from "../../apps/inventory/src/app.module";
import { ProductService } from "../../apps/inventory/src/products/product.service";
import { createTestDatabase, TEST_DATABASE_URL } from "./db";

describe("ProductService.upsert (Inventory is the product master)", () => {
  let pool: Pool;
  let app: INestApplication;
  let products: ProductService;

  beforeAll(async () => {
    pool = await createTestDatabase();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = "redis://127.0.0.1:1";
    process.env.SWEEPER_INTERVAL_MS = "0";
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    products = app.get(ProductService);
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });
  beforeEach(() => pool.query("TRUNCATE inventory.stock, inventory.reservations, inventory.outbox CASCADE"));

  const outbox = async () => (await pool.query(
    "SELECT type, key, correlation_id, payload FROM inventory.outbox ORDER BY id")).rows;
  const diya = { storeId: "s1", productId: "p1", name: "Diya set", pricePaise: 9900, available: 50 };

  it("creates the stock row and emits product.upserted, then stock.changed", async () => {
    await products.upsert(diya, "corr-1");

    const { rows: [s] } = await pool.query("SELECT name, price_paise, available, version FROM inventory.stock");
    expect(s).toEqual({ name: "Diya set", price_paise: "9900", available: 50, version: "1" });
    // Same key, product first: on one partition, Catalog learns the product before its stock.
    expect(await outbox()).toEqual([
      { type: "product.upserted", key: "s1:p1", correlation_id: "corr-1",
        payload: { store_id: "s1", product_id: "p1", name: "Diya set", price_paise: 9900, is_flash: false } },
      { type: "stock.changed", key: "s1:p1", correlation_id: "corr-1",
        payload: { store_id: "s1", product_id: "p1", available: 50, stock_version: 1 } },
    ]);
  });

  it("updates an existing product and bumps the stock version", async () => {
    await products.upsert(diya, "corr-1");
    await products.upsert({ ...diya, name: "Diya set (12)", pricePaise: 14900, available: 20 }, "corr-2");

    const { rows: [s] } = await pool.query("SELECT name, price_paise, available, version FROM inventory.stock");
    expect(s).toEqual({ name: "Diya set (12)", price_paise: "14900", available: 20, version: "2" });
    const events = (await outbox()).slice(2);
    expect(events.map((e) => e.type)).toEqual(["product.upserted", "stock.changed"]);
    expect(events[1].payload).toMatchObject({ available: 20, stock_version: 2 });
  });

  it("is_flash is Inventory's: stored on the stock row and carried in product.upserted", async () => {
    await products.upsert({ ...diya, isFlash: true }, "corr-1");
    const { rows: [s] } = await pool.query("SELECT is_flash FROM inventory.stock");
    expect(s.is_flash).toBe(true);
    expect((await outbox())[0].payload).toMatchObject({ is_flash: true });
  });

  it("a re-upsert can end the flash sale (the flag is replaced, not kept)", async () => {
    await products.upsert({ ...diya, isFlash: true }, "corr-1");
    await products.upsert(diya, "corr-2");
    const { rows: [s] } = await pool.query("SELECT is_flash FROM inventory.stock");
    expect(s.is_flash).toBe(false);
  });
});
