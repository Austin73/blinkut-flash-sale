import { Inject, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { EventEnvelope, Outcome, PG_POOL, REDIS, StreamConsumerBase } from "@app/shared";
import Redis from "ioredis";
import { Pool, PoolClient } from "pg";
import { CatalogCache } from "../products/catalog-cache";

// Keeps catalog.products in step with Inventory's events. Delivery, dedupe,
// backoff and dead-lettering live in StreamConsumerBase; stock only moves to a
// newer stock_version.
@Injectable()
export class StreamConsumer extends StreamConsumerBase {
  constructor(
    @Inject(PG_POOL) pool: Pool,
    @Inject(REDIS) redis: Redis,
    config: ConfigService,
    private readonly cache: CatalogCache,
  ) {
    super(pool, redis, config, {
      schema: "catalog",
      group: "catalog",
      producer: "inventory",
    });
  }

  // After the default handle() has committed (never inside the transaction: a reader
  // could re-cache the old list before the commit). Also on a duplicate, in case an
  // earlier attempt committed but crashed before invalidating.
  protected async handle(e: EventEnvelope): Promise<Outcome> {
    const outcome = await super.handle(e);
    const storeId = (e.payload as { store_id?: unknown }).store_id;
    if (this.handles(e.type) && typeof storeId === "string") await this.cache.invalidate(storeId);
    return outcome;
  }

  protected handles(type: string) {
    return type === "product.upserted" || type === "stock.changed";
  }

  protected async apply(client: PoolClient, e: EventEnvelope) {
    const p = e.payload as Record<string, any>;
    if (e.type === "product.upserted") {
      await client.query(
        `INSERT INTO catalog.products (store_id, product_id, name, price_paise, is_flash)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (store_id, product_id) DO UPDATE
           SET name = EXCLUDED.name, price_paise = EXCLUDED.price_paise, is_flash = EXCLUDED.is_flash`,
        // Events written before is_flash existed lack it: treat as not flash.
        [p.store_id, p.product_id, p.name, p.price_paise, p.is_flash === true],
      );
      return;
    }
    // Absolute value + version: a late or repeated event can never move stock backwards.
    const res = await client.query(
      `UPDATE catalog.products SET available = $3, stock_version = $4
        WHERE store_id = $1 AND product_id = $2 AND stock_version < $4`,
      [p.store_id, p.product_id, p.available, p.stock_version],
    );
    if (res.rowCount === 0) {
      const known = await client.query(
        "SELECT 1 FROM catalog.products WHERE store_id = $1 AND product_id = $2",
        [p.store_id, p.product_id],
      );
      // Should be impossible (same key, product first). Fail and retry rather than lose it.
      if (!known.rowCount)
        throw new Error(`stock.changed before product.upserted for ${e.key}`);
    }
  }
}
