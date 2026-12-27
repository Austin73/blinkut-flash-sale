import { Inject, Injectable } from "@nestjs/common";
import { PG_POOL } from "@app/shared";
import { Pool } from "pg";

export interface ProductInput {
  storeId: string;
  productId: string;
  name: string;
  pricePaise: number;
  available: number;
  isFlash?: boolean; // default false
}

// Creates or replaces a product at a store (used by seeding and the eval hook).
// One transaction: the stock row and both events commit together.
@Injectable()
export class ProductService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // cancelHolds (eval reset): void the product's HELD reservations in the same
  // transaction, without returning their stock, so a reset never ends above `available`.
  async upsert(
    p: ProductInput,
    correlationId: string,
    opts: { cancelHolds?: boolean } = {},
  ): Promise<void> {
    try {
      await this.upsertOnce(p, correlationId, opts);
    } catch (err) {
      // Deadlock with the sweeper (it locks holds, then stock; we lock stock, then
      // holds). Postgres aborted us; the other side has finished, so one retry suffices.
      if ((err as { code?: string }).code !== "40P01") throw err;
      await this.upsertOnce(p, correlationId, opts);
    }
  }

  private async upsertOnce(
    p: ProductInput,
    correlationId: string,
    opts: { cancelHolds?: boolean },
  ): Promise<void> {
    const key = `${p.storeId}:${p.productId}`;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (opts.cancelHolds) {
        // Lock the stock row first: no reserve can add a hold between the cancel and the reset.
        await client.query(
          "SELECT 1 FROM inventory.stock WHERE store_id = $1 AND product_id = $2 FOR UPDATE",
          [p.storeId, p.productId],
        );
        await client.query(
          `UPDATE inventory.reservations SET status = 'RELEASED'
            WHERE store_id = $1 AND product_id = $2 AND status = 'HELD'`,
          [p.storeId, p.productId],
        );
      }
      // Setting `available` is a reset (seeding), not a sale: reserves never use this path.
      const {
        rows: [stock],
      } = await client.query(
        `INSERT INTO inventory.stock (store_id, product_id, name, price_paise, available, is_flash)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (store_id, product_id) DO UPDATE
           SET name = EXCLUDED.name, price_paise = EXCLUDED.price_paise, is_flash = EXCLUDED.is_flash,
               available = EXCLUDED.available, version = inventory.stock.version + 1
         RETURNING available, version`,
        [p.storeId, p.productId, p.name, p.pricePaise, p.available, p.isFlash ?? false],
      );
      // product.upserted first: same key, same partition, so Catalog creates the
      // row before the stock event that updates it.
      const insert = `INSERT INTO inventory.outbox (type, key, correlation_id, payload)
                      VALUES ($1, $2, $3, $4)`;
      await client.query(insert, [
        "product.upserted",
        key,
        correlationId,
        {
          store_id: p.storeId,
          product_id: p.productId,
          name: p.name,
          price_paise: p.pricePaise,
          is_flash: p.isFlash ?? false,
        },
      ]);
      await client.query(insert, [
        "stock.changed",
        key,
        correlationId,
        {
          store_id: p.storeId,
          product_id: p.productId,
          available: stock.available,
          stock_version: Number(stock.version),
        },
      ]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
