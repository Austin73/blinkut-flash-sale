import { readdirSync, readFileSync } from "fs";
import { join } from "path";
// Plain CommonJS so the live check script (node) can use the same validator.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { validate } = require("../scripts/lib/schema-lite.js") as { validate: (schema: object, value: unknown) => string[] };

const DIR = join(__dirname, "../docs/events");
const schema = (name: string) => JSON.parse(readFileSync(join(DIR, `${name}.schema.json`), "utf8"));
const EMITTED = ["product.upserted", "stock.changed", "reservation.expired", "reservation.committed", "reservation.commit_rejected",
  "reservation.released", "order.created", "payment.succeeded", "order.confirmed", "order.cancelled", "refund.requested"];

describe("event contracts", () => {
  it("every event type the code emits has a schema, and nothing else does", () => {
    const files = readdirSync(DIR).filter((f) => f.endsWith(".schema.json")).map((f) => f.replace(".schema.json", ""));
    expect(files.filter((f) => f !== "envelope").sort()).toEqual([...EMITTED].sort());
    // the producers' source really emits these (catches a new type without a schema)
    const src = (p: string) => readFileSync(join(__dirname, "..", p), "utf8");
    const code = ["apps/inventory/src", "apps/checkout/src"].flatMap((d) => readdirSync(join(__dirname, "..", d), { recursive: true })
      .filter((f) => String(f).endsWith(".ts")).map((f) => src(join(d, String(f))))).join("\n");
    for (const t of EMITTED) expect(code).toContain(t);
  });

  it("validator: required, types, enums, formats, no unknown fields", () => {
    const s = schema("order.cancelled");
    const ok = { order_id: "3d3ded78-1293-4005-bb9b-60abda435931", reservation_id: "3d3ded78-1293-4005-bb9b-60abda435931",
      user_id: "u1", reason: "payment_timeout" };
    expect(validate(s, ok)).toEqual([]);
    expect(validate(s, { ...ok, user_id: undefined })).toEqual([]); // optional: older events lack it
    expect(validate(s, { ...ok, reason: "bored" })).toEqual(["reason: must be one of payment_failed, payment_timeout, commit_rejected"]);
    expect(validate(s, { ...ok, order_id: "o1" })).toEqual(["order_id: must be a uuid"]);
    expect(validate(s, { ...ok, extra: 1 })).toEqual(["extra: unknown field"]);
    const { reason, ...noReason } = ok;
    expect(validate(s, noReason)).toEqual(["reason: required"]);
    expect(validate(schema("stock.changed"), { store_id: "s1", product_id: "p1", available: 1.5, stock_version: 2 }))
      .toEqual(["available: must be an integer"]);
  });

  it("the envelope schema matches what the relays put on the stream", () => {
    expect(validate(schema("envelope"), { event_id: "3d3ded78-1293-4005-bb9b-60abda435931", type: "stock.changed", version: 1,
      occurred_at: "2026-12-26T20:03:00.000Z", correlation_id: "abc", key: "s1:p1", payload: {} })).toEqual([]);
    expect(validate(schema("envelope"), { event_id: "x", type: "t", version: 1 }).length).toBeGreaterThan(0);
  });
});
