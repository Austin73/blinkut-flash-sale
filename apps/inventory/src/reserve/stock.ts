import { PoolClient } from "pg";

// Inside the caller's transaction. Writes an Inventory outbox event.
export function writeOutbox(client: PoolClient, type: string, key: string, correlationId: string, payload: object) {
  return client.query(
    "INSERT INTO inventory.outbox (type, key, correlation_id, payload) VALUES ($1, $2, $3, $4)",
    [type, key, correlationId, payload],
  );
}

// Gives released units back and tells Catalog, in the caller's transaction.
// Every release path (sweeper, cancelled order) goes through here, so stock and
// its stock.changed event can never get out of step.
export async function returnStock(
  client: PoolClient, storeId: string, productId: string, qty: number, correlationId: string,
) {
  const { rows: [stock] } = await client.query(
    `UPDATE inventory.stock SET available = available + $3, version = version + 1
      WHERE store_id = $1 AND product_id = $2
     RETURNING available, version`,
    [storeId, productId, qty],
  );
  await writeOutbox(client, "stock.changed", `${storeId}:${productId}`, correlationId, {
    store_id: storeId, product_id: productId, available: stock.available, stock_version: Number(stock.version),
  });
}
