// Seeds demo products through ProductService, so every row gets its
// product.upserted + stock.changed events (never insert stock with raw SQL).
// Run inside the inventory container: npm run seed
import { NestFactory } from "@nestjs/core";
import { randomUUID } from "crypto";
import { AppModule } from "./app.module";
import { ProductInput, ProductService } from "./products/product.service";

const PRODUCTS: ProductInput[] = [
  {
    storeId: "s1",
    productId: "p1",
    name: "Diya set",
    pricePaise: 9900,
    available: 50,
  },
  {
    storeId: "s1",
    productId: "p2",
    name: "Rangoli colours",
    pricePaise: 4900,
    available: 100,
  },
  {
    storeId: "s1",
    productId: "p3",
    name: "Sweets box",
    pricePaise: 29900,
    available: 20,
  },
];

async function seed() {
  // A script, not a server: no sweeper or relay timers (the running app relays the events).
  process.env.SWEEPER_INTERVAL_MS = "0";
  process.env.RELAY_INTERVAL_MS = "0";
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ["error", "warn"],
  });
  const products = app.get(ProductService);
  const correlationId = `seed-${randomUUID()}`;
  for (const p of PRODUCTS) await products.upsert(p, correlationId);
  console.log(
    `seeded ${PRODUCTS.length} products (correlation ${correlationId})`,
  );
  await app.close();
}

seed().catch((err) => {
  console.error(err);
  process.exit(1);
});
