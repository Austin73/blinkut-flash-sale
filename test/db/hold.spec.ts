import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { Pool } from "pg";
import request from "supertest";
import { AppModule } from "../../apps/inventory/src/app.module";
import { ExpirySweeper } from "../../apps/inventory/src/reserve/expiry.sweeper";
import { createTestDatabase, TEST_DATABASE_URL } from "./db";

// Checkout calls this before taking payment: extend the lease past the payment window.
describe("POST /internal/reservations/:id/hold", () => {
  let pool: Pool;
  let app: INestApplication;
  const hold = (id: string, userId: unknown = "u1") =>
    request(app.getHttpServer()).post(`/internal/reservations/${id}/hold`).send({ user_id: userId });
  // A HELD reservation of 2 units (stock already taken), expiring `expiresIn` from now.
  const addHold = async (expiresIn = "120 seconds", status = "HELD") => (await pool.query(
    `INSERT INTO inventory.reservations (user_id, store_id, product_id, qty, price_paise, status, expires_at)
     VALUES ('u1', 's1', 'p1', 2, 9900, $1, now() + $2::interval) RETURNING id`,
    [status, expiresIn])).rows[0].id as string;
  const row = async (id: string) => (await pool.query(
    `SELECT status, extract(epoch FROM expires_at - now()) AS secs_left
       FROM inventory.reservations WHERE id = $1`, [id])).rows[0];

  beforeAll(async () => {
    pool = await createTestDatabase();
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = "redis://127.0.0.1:1";
    process.env.SWEEPER_INTERVAL_MS = "0";
    process.env.RELAY_INTERVAL_MS = "0";
    process.env.PAYMENT_TIMEOUT_SECONDS = "60";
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
                      VALUES ('s1', 'p1', 'Diya set', 8, 9900)`);
  });

  it("extends a valid hold to payment timeout + 30 s and returns its terms", async () => {
    const id = await addHold("20 seconds");
    const res = await hold(id).expect(200);
    expect(res.body).toMatchObject({
      reservation_id: id, store_id: "s1", product_id: "p1", qty: 2, price_paise: 9900,
    });
    expect(Date.parse(res.body.expires_at)).toBeGreaterThan(Date.now() + 85_000);
    const r = await row(id);
    expect(r.status).toBe("HELD");
    expect(Number(r.secs_left)).toBeGreaterThan(85);
    expect(Number(r.secs_left)).toBeLessThanOrEqual(90);
  });

  it("never shortens a lease that is already longer", async () => {
    const id = await addHold("300 seconds");
    await hold(id).expect(200);
    expect(Number((await row(id)).secs_left)).toBeGreaterThan(295);
  });

  it("a held reservation survives the sweep that would have released it", async () => {
    const id = await addHold("1 second");
    await hold(id).expect(200);
    await pool.query("UPDATE inventory.reservations SET expires_at = expires_at - interval '60 seconds'");
    await app.get(ExpirySweeper).sweepOnce(); // 1 s lease alone would be long gone
    expect((await row(id)).status).toBe("HELD");
  });

  it("404 for another user's reservation or an unknown id (existence is not revealed)", async () => {
    const id = await addHold();
    await hold(id, "someone-else").expect(404);
    await hold(randomUUID()).expect(404);
  });

  it.each([
    ["expired", "-1 second", "HELD"],
    ["released", "120 seconds", "RELEASED"],
    ["committed", "120 seconds", "COMMITTED"],
  ])("409 for a %s reservation, unchanged", async (_case, expiresIn, status) => {
    const id = await addHold(expiresIn, status);
    const before = await row(id);
    await hold(id).expect(409);
    expect((await row(id)).status).toBe(before.status);
  });

  it.each([
    ["a non-UUID id", "not-a-uuid", "u1"],
    ["a missing user_id", randomUUID(), null],
  ])("400 for %s", async (_case, id, userId) => {
    await hold(id, userId).expect(400);
  });

  it("racing the sweeper at the moment of expiry: held or released, never both", async () => {
    for (let round = 0; round < 30; round++) {
      await pool.query("TRUNCATE inventory.reservations, inventory.outbox");
      await pool.query("UPDATE inventory.stock SET available = 8");
      const id = await addHold(`${round % 10} milliseconds`);
      const [res] = await Promise.all([hold(id), app.get(ExpirySweeper).sweepOnce()]);
      await app.get(ExpirySweeper).sweepOnce(); // a 409 means "not extended": the next sweep frees it
      const r = await row(id);
      const { rows: [s] } = await pool.query("SELECT available FROM inventory.stock");
      if (res.status === 200) {
        expect([r.status, Number(r.secs_left) > 80, s.available]).toEqual(["HELD", true, 8]);
      } else {
        expect(res.status).toBe(409);
        expect([r.status, s.available]).toEqual(["RELEASED", 10]); // 2 units back exactly once
      }
    }
  });
});
