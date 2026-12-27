// End-to-end checkout saga through the gateway: 10 buyers, 8 units. Each buyer
// reserves 1 and checks out; we poll GET /api/orders/:id until every order is
// final. The mock provider is random (fails, duplicates, late webhooks), so a
// late one can take ~60 s (payment timeout). Prints a JSON summary.
// Usage: node scripts/saga-e2e.mjs <gateway> <store> <product>
// Every real response body is also checked against docs/openapi.json (contract drift fails the smoke test).
import { readFileSync } from "fs";
import { createRequire } from "module";
const { validate } = createRequire(import.meta.url)("./lib/schema-lite.js");
const spec = JSON.parse(readFileSync(new URL("../docs/openapi.json", import.meta.url)));
const contract = (path, method, status, body) => {
  const schema = spec.paths[path][method].responses[status]?.content?.["application/json"]?.schema;
  const errors = schema ? validate(schema, body) : [`status ${status} not documented`];
  if (errors.length) throw new Error(`${method.toUpperCase()} ${path} ${status} breaks docs/openapi.json: ${errors.join("; ")}`);
};
const [G, store, product] = process.argv.slice(2);
const api = (path, opts = {}) => fetch(`http://${G}${path}`, {
  ...opts, headers: { "content-type": "application/json", ...opts.headers } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FINAL = new Set(["CONFIRMED", "CANCELLED"]);

const setup = await api("/api/eval/setup", { method: "POST",
  body: JSON.stringify({ store_id: store, product_id: product, stock: 8, users: 10 }) });
if (!setup.ok) throw new Error(`eval setup: ${setup.status}`);
const { users } = await setup.json();

const outcomes = await Promise.all(users.map(async (u, i) => {
  const auth = { authorization: `Bearer ${u.token}` };
  const r = await api("/api/cart/reserve", { method: "POST", headers: auth,
    body: JSON.stringify({ store_id: store, product_id: product, qty: 1 }) });
  const rb = await r.json();
  contract("/api/cart/reserve", "post", String(r.status), rb);
  if (r.status === 409) return "SOLD_OUT";
  if (r.status !== 201) return `RESERVE_${r.status}`;
  const { reservation_id } = rb;
  const c = await api("/api/checkout", { method: "POST", headers: { ...auth, "idempotency-key": `${product}-${i}` },
    body: JSON.stringify({ reservation_id }) });
  const cb = await c.json();
  contract("/api/checkout", "post", String(c.status), cb);
  if (c.status !== 201) return `CHECKOUT_${c.status}`;
  const { id } = cb;
  for (const end = Date.now() + 75_000; Date.now() < end; await sleep(250)) {
    const res = await api(`/api/orders/${id}`, { headers: auth });
    const o = await res.json();
    contract("/api/orders/{id}", "get", String(res.status), o);
    if (FINAL.has(o.status)) return o.status;
  }
  return "NOT_FINAL";
}));
const summary = {};
for (const o of outcomes) summary[o] = (summary[o] ?? 0) + 1;
console.log(JSON.stringify(summary));
