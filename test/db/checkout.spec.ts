import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { createServer, Server } from "http";
import { AddressInfo } from "net";
import { Pool } from "pg";
import request from "supertest";
import { partitionOf, streamName } from "@app/shared";
import { AppModule } from "../../apps/checkout/src/app.module";
import { CheckoutRelay } from "../../apps/checkout/src/outbox/checkout.relay";
import { createTestDatabase, createTestRedis, redisReady, TEST_DATABASE_URL, TEST_REDIS_URL } from "./db";

// Fake Inventory /hold: 2 units at 9900 unless told otherwise for an id.
const holdCalls: { id: string; body: any }[] = [];
const holdReply = new Map<string, number | "drop">();
function fakeInventory(): Promise<Server> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const id = /^\/internal\/reservations\/([^/]+)\/hold$/.exec(req.url ?? "")?.[1] ?? "";
      holdCalls.push({ id, body: JSON.parse(raw || "{}") });
      const reply = holdReply.get(id) ?? 200;
      if (reply === "drop") return req.socket.destroy(); // Inventory unreachable
      res.writeHead(reply, { "content-type": "application/json" });
      res.end(reply !== 200 ? "{}" : JSON.stringify({
        reservation_id: id, store_id: "s1", product_id: "p1", qty: 2, price_paise: 9900,
        expires_at: new Date(Date.now() + 90_000).toISOString(),
      }));
    });
  });
  return new Promise((resolve) => server.listen(0, () => resolve(server)));
}

describe("POST /api/checkout", () => {
  let pool: Pool;
  let app: INestApplication;
  let inventory: Server;
  const checkout = (reservationId: unknown, key: string | null = "key-1", userId = "u1") => {
    const req = request(app.getHttpServer()).post("/api/checkout")
      .set("X-User-Id", userId).set("X-Correlation-Id", "corr-co");
    return (key === null ? req : req.set("Idempotency-Key", key)).send({ reservation_id: reservationId });
  };
  const count = async (table: string) =>
    Number((await pool.query(`SELECT count(*) FROM checkout.${table}`)).rows[0].count);

  beforeAll(async () => {
    pool = await createTestDatabase();
    inventory = await fakeInventory();
    Object.assign(process.env, {
      DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, RELAY_INTERVAL_MS: "0",
      PAYMENT_TIMEOUT_SECONDS: "60", PAYMENT_PROVIDER_URL: "http://127.0.0.1:1", CONSUMER_INTERVAL_MS: "0",
      INVENTORY_URL: `http://127.0.0.1:${(inventory.address() as AddressInfo).port}`,
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await redisReady(app);
  });
  afterAll(async () => {
    await app.close();
    inventory.close();
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE checkout.orders, checkout.idempotency_keys, checkout.outbox CASCADE");
    holdCalls.length = 0;
    holdReply.clear();
  });

  it("creates a PENDING_PAYMENT order priced by Inventory, with order.created in the outbox", async () => {
    const rid = randomUUID();
    const res = await checkout(rid).expect(201);
    expect(res.body).toMatchObject({ status: "PENDING_PAYMENT", amount_paise: 19800 });
    const due = Date.parse(res.body.payment_due_at) - Date.now();
    expect(due).toBeGreaterThan(55_000);
    expect(due).toBeLessThanOrEqual(61_000); // DB clock (Docker VM) vs host clock: allow drift
    expect(holdCalls).toEqual([{ id: rid, body: { user_id: "u1" } }]);

    const { rows: [order] } = await pool.query("SELECT * FROM checkout.orders");
    expect(order).toMatchObject({ id: res.body.id, user_id: "u1", reservation_id: rid, amount_paise: "19800" });
    const { rows: [event] } = await pool.query("SELECT type, key, correlation_id, payload FROM checkout.outbox");
    expect(event).toMatchObject({
      type: "order.created", key: res.body.id, correlation_id: "corr-co",
      payload: { order_id: res.body.id, user_id: "u1", reservation_id: rid, amount_paise: 19800 },
    });
  });

  it("a retry with the same key replays the identical response, without a second order or hold", async () => {
    const rid = randomUUID();
    const first = await checkout(rid).expect(201);
    const again = await checkout(rid).expect(201);
    expect(again.body).toEqual(first.body);
    expect(await count("orders")).toBe(1);
    expect(holdCalls).toHaveLength(1);
  });

  it("20 identical requests at once: one order, 20 identical responses", async () => {
    const rid = randomUUID();
    const replies = await Promise.all(Array.from({ length: 20 }, () => checkout(rid)));
    expect(replies.map((r) => r.status)).toEqual(Array(20).fill(201));
    expect(new Set(replies.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect(await count("orders")).toBe(1);
    expect(await count("outbox")).toBe(1);
  });

  it("422 for the same key with a different body", async () => {
    await checkout(randomUUID()).expect(201);
    await checkout(randomUUID()).expect(422);
    expect(await count("orders")).toBe(1);
  });

  it("409 for a second key on the same reservation: one order per hold", async () => {
    const rid = randomUUID();
    await checkout(rid, "key-1").expect(201);
    await checkout(rid, "key-2").expect(409);
    expect(await count("orders")).toBe(1);
  });

  it("keys are per user: another user's same key never returns the first user's order", async () => {
    const a = await checkout(randomUUID(), "shared-key", "alice").expect(201);
    const b = await checkout(randomUUID(), "shared-key", "bob").expect(201);
    expect(b.body.id).not.toBe(a.body.id);
  });

  it.each([
    [404, 404],
    [409, 409],
    [500, 503],
    ["drop" as const, 503],
  ])("Inventory %s → %s, nothing stored, and a retry is evaluated again", async (reply, expected) => {
    const rid = randomUUID();
    holdReply.set(rid, reply);
    await checkout(rid).expect(expected);
    expect(await count("idempotency_keys")).toBe(0);
    holdReply.delete(rid);
    await checkout(rid).expect(201);
  });

  it.each([
    ["no Idempotency-Key", randomUUID(), null],
    ["an over-long key", randomUUID(), "k".repeat(129)],
    ["a key with spaces", randomUUID(), "has spaces"],
    ["a non-UUID reservation_id", "r1", "key-1"],
  ])("400 for %s", async (_case, rid, key) => {
    await checkout(rid, key).expect(400);
    expect(holdCalls).toHaveLength(0);
  });

  it("the relay publishes order.created to checkout.events.*", async () => {
    const redis = await createTestRedis();
    try {
      const { body } = await checkout(randomUUID()).expect(201);
      expect(await app.get(CheckoutRelay).publishOnce()).toBe(1);
      const entries = await redis.xrange(streamName("checkout", partitionOf(body.id)), "-", "+");
      expect(JSON.parse(entries[0][1][1])).toMatchObject({ type: "order.created", key: body.id });
    } finally {
      await app.get(CheckoutRelay).onModuleDestroy();
      redis.disconnect();
    }
  });
});
