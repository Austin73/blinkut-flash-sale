import { Controller, Get, Inject, Param } from "@nestjs/common";
import { PG_POOL } from "@app/shared";
import { Pool } from "pg";
import { CatalogCache } from "./catalog-cache";

// Reads only Catalog's own read model; never calls Inventory, so the product
// list stays up when Inventory is slow or down (M5). Stock may lag by the
// event pipeline (target: a few seconds), plus up to the cache TTL.
@Controller("api/stores")
export class ProductsController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, private readonly cache: CatalogCache) {}

  @Get(":storeId/products")
  async list(@Param("storeId") storeId: string) {
    const cached = await this.cache.get<unknown[]>(storeId);
    if (cached) return cached;
    const { rows } = await this.pool.query(
      `SELECT product_id, name, price_paise, is_flash, available
         FROM catalog.products WHERE store_id = $1 ORDER BY name, product_id`,
      [storeId],
    );
    // pg returns bigint as a string; prices in paise fit safely in a JS number.
    const products = rows.map((r) => ({ ...r, price_paise: Number(r.price_paise) }));
    await this.cache.set(storeId, products);
    return products;
  }
}
