import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { Pool } from "pg";
import request from "supertest";
import { AppModule } from "../../apps/checkout/src/app.module";
import { createTestDatabase, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

// The brief: GET /api/orders/:id returns status (CONFIRMED once paid). Owner only.
describe("GET /api/orders/:id", () => {
  let pool: Pool;
  let app: INestApplication;
  const get = (id: string, userId = "u1") =>
    request(app.getHttpServer()).get(`/api/orders/${id}`).set("X-User-Id", userId);
  const addOrder = async (status: string, refund: string | null = null) => (await pool.query(
    `INSERT INTO checkout.orders (user_id, reservation_id, amount_paise, status, refund_status, payment_due_at)
     VALUES ('u1', gen_random_uuid(), 19800, $1, $2, now() + interval '60 seconds') RETURNING id`,
    [status, refund])).rows[0].id as string;

  beforeAll(async () => {
    pool = await createTestDatabase();
    Object.assign(process.env, {
      DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, INVENTORY_URL: "http://127.0.0.1:1",
      PAYMENT_PROVIDER_URL: "http://127.0.0.1:1", PAYMENT_WEBHOOK_SECRET: "x",
      RELAY_INTERVAL_MS: "0", CONSUMER_INTERVAL_MS: "0", PAYMENT_SWEEP_INTERVAL_MS: "0",
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });
  beforeEach(() => pool.query("TRUNCATE checkout.orders CASCADE"));

  it("shows the owner their order", async () => {
    const id = await addOrder("CONFIRMED");
    const res = await get(id).expect(200);
    expect(res.body).toEqual({
      id, status: "CONFIRMED", amount_paise: 19800, refund_status: null,
      payment_due_at: expect.any(String), created_at: expect.any(String), updated_at: expect.any(String),
    });
  });

  it("shows where the money is for a cancelled, refunded order", async () => {
    const id = await addOrder("CANCELLED", "DONE");
    expect((await get(id).expect(200)).body).toMatchObject({ status: "CANCELLED", refund_status: "DONE" });
  });

  it("404 for someone else's order and for an unknown id (existence is not revealed)", async () => {
    const id = await addOrder("CONFIRMED");
    await get(id, "u2").expect(404);
    await get(randomUUID()).expect(404);
  });

  it("400 for a non-UUID id; 401 without X-User-Id", async () => {
    await get("o1").expect(400);
    await request(app.getHttpServer()).get(`/api/orders/${randomUUID()}`).expect(401);
  });
});
