import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PG_POOL } from "@app/shared";
import { Pool, PoolClient } from "pg";
import request from "supertest";
import { AppModule } from "../../apps/inventory/src/app.module";
import { OutboxRelay } from "../../apps/inventory/src/outbox/outbox.relay";
import { createTestDatabase, createTestRedis, redisReady, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

// Too many requests already waiting for a DB connection → shed at once (429), not queue.
describe("reserve backpressure", () => {
  let pool: Pool;
  let app: INestApplication;
  const reserve = (user: string) => request(app.getHttpServer()).post("/api/cart/reserve")
    .set("X-User-Id", user).send({ store_id: "s1", product_id: "p1", qty: 1 });

  beforeAll(async () => {
    pool = await createTestDatabase();
    (await createTestRedis()).disconnect();
    Object.assign(process.env, {
      DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, PG_POOL_MAX: "3", MAX_POOL_WAITING: "2",
      SWEEPER_INTERVAL_MS: "0", RELAY_INTERVAL_MS: "0", CONSUMER_INTERVAL_MS: "0",
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await redisReady(app);
    await pool.query("TRUNCATE inventory.stock, inventory.reservations, inventory.outbox CASCADE");
    await pool.query(`INSERT INTO inventory.stock (store_id, product_id, name, available, price_paise)
                      VALUES ('s1', 'p1', 'Diya set', 100, 9900)`);
  });
  afterAll(async () => {
    delete process.env.PG_POOL_MAX;
    delete process.env.MAX_POOL_WAITING;
    await app.get(OutboxRelay).onModuleDestroy();
    await app.close();
    await pool.end();
  });

  it("with the pool busy: 2 requests queue, the 3rd gets 429 + Retry-After at once; the queued ones succeed", async () => {
    const appPool = app.get<Pool>(PG_POOL);
    const held: PoolClient[] = await Promise.all([1, 2, 3].map(() => appPool.connect())); // DB "slow"
    const pending = ["a", "b", "c"].map((u) => reserve(u).then((r) => r));
    await new Promise((r) => setTimeout(r, 300));
    held.forEach((c) => c.release());
    const res = await Promise.all(pending);
    const codes = res.map((r) => r.status).sort();
    expect(codes).toEqual([201, 201, 429]);
    const shed = res.find((r) => r.status === 429)!;
    // jittered 1-3 s: shed clients must not all come back on the same second
    expect(["1", "2", "3"]).toContain(shed.headers["retry-after"]);
    expect(shed.body).toMatchObject({ error: "overloaded" });
  });

  it("normal load: nothing is shed", async () => {
    const codes = (await Promise.all(["d", "e", "f"].map((u) => reserve(u)))).map((r) => r.status);
    expect(codes).toEqual([201, 201, 201]);
  });

  it("Retry-After for overload is jittered across 1-3 s (synchronised retries would overload again)", async () => {
    const appPool = app.get<Pool>(PG_POOL);
    const seen = new Set<string>();
    for (let round = 0; round < 6 && seen.size < 2; round++) {
      const held: PoolClient[] = await Promise.all([1, 2, 3].map(() => appPool.connect()));
      const pending = ["a", "b", "c", "d", "e", "f"].map((u) => reserve(`${u}${round}`));
      await new Promise((r) => setTimeout(r, 200));
      held.forEach((c) => c.release());
      for (const r of await Promise.all(pending)) if (r.status === 429) seen.add(r.headers["retry-after"]);
    }
    expect(seen.size).toBeGreaterThanOrEqual(2);
  });
});
