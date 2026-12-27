// Chaos test (G1): SIGKILL Inventory while its saga consumer is handling
// payment.succeeded events, keep it down, bring it back, and prove recovery.
// Usage: node scripts/chaos-test.mjs   (stack up, EVAL_HOOKS=true)
//
// A timed kill rarely lands inside a batch (a batch takes milliseconds), so the
// script also makes that case certain: while Inventory is dead it reads events AS
// Inventory's consumer (inventory-0) without acking them, the exact state of a
// consumer killed between reading a batch and acking it.
//
// What must hold afterwards (at-least-once delivery + idempotent consumers):
//  - events delivered but not acked when it died are re-read from its own pending list
//  - every order reaches CONFIRMED or CANCELLED; confirmed orders = committed reservations
//  - stock balances (available + held + committed = stock): nothing applied twice
//  - no new dead letters (a dead consumer is infrastructure, not a poison event)
//  - at most one notification per order and kind
import { execSync } from "child_process";
import { readFileSync } from "fs";
import pg from "pg";
import Redis from "ioredis";

const G = "http://localhost:8080";
const STOCK = 30, BUYERS = 40, DOWN_MS = 10_000;
const PARTITIONS = 4; // libs/shared/src/events.ts
const env = Object.fromEntries(readFileSync(".env", "utf8").split("\n").filter((l) => /^\w+=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = (path, opts = {}) => fetch(`${G}${path}`, { ...opts, headers: { "content-type": "application/json", ...opts.headers } });
const sh = (cmd) => execSync(cmd, { stdio: "pipe" }).toString().trim();
const db = new pg.Client({ host: "localhost", port: Number(env.POSTGRES_HOST_PORT ?? 5433), user: env.POSTGRES_USER, password: env.POSTGRES_PASSWORD, database: "blinkut" });
const redis = new Redis({ port: Number(env.REDIS_HOST_PORT ?? 6380) });
await db.connect();

// The inventory group's backlog on checkout.events.*: lag (not yet delivered) and pending (delivered, not acked).
async function backlog() {
  let lag = 0, pending = 0;
  for (let p = 0; p < PARTITIONS; p++) {
    for (const g of await redis.xinfo("GROUPS", `checkout.events.${p}`).catch(() => [])) {
      const i = Object.fromEntries(Array.from({ length: g.length / 2 }, (_, k) => [g[2 * k], g[2 * k + 1]]));
      if (i.name === "inventory") { lag += Number(i.lag ?? 0); pending += Number(i.pending); }
    }
  }
  return { lag, pending };
}

const P = `chaos-${Date.now()}`;
const dlqBefore = await redis.xlen("inventory.dlq");
const setup = await api("/api/eval/setup", { method: "POST", body: JSON.stringify({ store_id: "s1", product_id: P, stock: STOCK, users: BUYERS }) });
const { users } = await setup.json();

// 1. Everyone reserves and checks out (payments start: webhooks arrive 0.5-3 s later).
const orders = (await Promise.all(users.map(async (u, i) => {
  const auth = { authorization: `Bearer ${u.token}` };
  const r = await api("/api/cart/reserve", { method: "POST", headers: auth, body: JSON.stringify({ store_id: "s1", product_id: P, qty: 1 }) });
  if (r.status !== 201) return null;
  const c = await api("/api/checkout", { method: "POST", headers: { ...auth, "idempotency-key": `${P}-${i}` },
    body: JSON.stringify({ reservation_id: (await r.json()).reservation_id }) });
  return c.status === 201 ? { id: (await c.json()).id, auth } : null;
}))).filter(Boolean);
console.log(`== ${orders.length} orders placed for ${STOCK} units (${BUYERS} buyers)`);

// 2. Kill Inventory mid-flow, hard: no shutdown hooks, no acks, no lock release.
await sleep(1500);
sh("docker compose kill -s SIGKILL inventory");
const atKill = await backlog();
const committedAtKill = Number((await db.query("SELECT count(*) FROM inventory.reservations WHERE product_id = $1 AND status = 'COMMITTED'", [P])).rows[0].count);
console.log(`== SIGKILL inventory: ${committedAtKill} commits done, ${atKill.pending} events delivered but not acked, ${atKill.lag} not yet delivered`);
let peak = atKill;
let orphaned = 0;
for (const end = Date.now() + DOWN_MS; Date.now() < end; await sleep(1000)) {
  if (!orphaned && Date.now() > end - DOWN_MS / 2) {
    // Deliver what has piled up to inventory-0 and "die" before acking.
    for (let p = 0; p < PARTITIONS; p++) {
      const r = await redis.xreadgroup("GROUP", "inventory", "inventory-0", "COUNT", 100, "STREAMS", `checkout.events.${p}`, ">")
      orphaned += r?.[0]?.[1]?.length ?? 0;
    }
    console.log(`== ${orphaned} events delivered to inventory-0 and never acked (as if it died mid-batch)`);
  }
  const b = await backlog();
  if (b.lag + b.pending > peak.lag + peak.pending) peak = b;
}
console.log(`== down ${DOWN_MS / 1000} s: backlog grew to ${peak.lag + peak.pending} (payments keep arriving; Checkout keeps publishing)`);

// 3. Bring it back and time the drain.
const t0 = Date.now();
sh("docker compose start inventory");
let drainedMs = null;
for (const end = Date.now() + 60_000; Date.now() < end; await sleep(250)) {
  const b = await backlog();
  if (b.lag === 0 && b.pending === 0) { drainedMs = Date.now() - t0; break; }
}
console.log(`== restarted: backlog drained ${drainedMs === null ? "NEVER" : `${(drainedMs / 1000).toFixed(1)} s after start (includes boot)`}`);

// 4. Every order final, then the invariants.
const final = new Set(["CONFIRMED", "CANCELLED"]);
const status = {};
const finalBy = Date.now() + 90_000; // one deadline for all (the saga timeout is 60 s)
for (const o of orders) {
  for (; Date.now() < finalBy; await sleep(500)) {
    const s = (await (await api(`/api/orders/${o.id}`, { headers: o.auth })).json()).status;
    if (final.has(s)) { status[s] = (status[s] ?? 0) + 1; break; }
  }
}
await sleep(2000); // last stock and notification events
const one = async (q) => (await db.query(q, [P])).rows[0];
const res = await one(`SELECT s.available,
  coalesce(sum(r.qty) FILTER (WHERE r.status = 'HELD'), 0)::int AS held,
  coalesce(sum(r.qty) FILTER (WHERE r.status = 'COMMITTED'), 0)::int AS committed
  FROM inventory.stock s LEFT JOIN inventory.reservations r USING (store_id, product_id)
  WHERE s.store_id = 's1' AND s.product_id = $1 GROUP BY s.available`);
const ids = orders.map((o) => o.id);
const notified = (await db.query("SELECT kind, count(*)::int AS n, count(DISTINCT order_id)::int AS orders FROM notification.sent WHERE order_id = ANY($1) GROUP BY kind", [ids])).rows;
const dlqAfter = await redis.xlen("inventory.dlq");
await db.end();
redis.disconnect();

const checks = {
  "every order final": (status.CONFIRMED ?? 0) + (status.CANCELLED ?? 0) === orders.length,
  "confirmed orders = committed reservations": (status.CONFIRMED ?? 0) === res.committed,
  "stock balances (available + held + committed = stock)": res.available + res.held + res.committed === STOCK,
  "no new dead letters": dlqAfter === dlqBefore,
  "one notification per order and kind": notified.every((n) => n.n === n.orders),
  "backlog drained": drainedMs !== null,
  "mid-batch case exercised": orphaned > 0 || atKill.pending > 0,
};
console.log(JSON.stringify({ product: P, orders: status, stock: { total: STOCK, ...res }, at_kill: { ...atKill, commits_done: committedAtKill },
  peak_backlog: peak, orphaned_mid_batch: orphaned, drained_after_start_ms: drainedMs, notifications: notified, checks }, null, 2));
const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
console.log(failed.length ? `FAIL: ${failed.join("; ")}` : "PASS");
process.exit(failed.length ? 1 : 0);
