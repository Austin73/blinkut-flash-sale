// Flash-sale load test (k6). Run with scripts/load-test.sh small|full.
// Two scenarios at once, through the gateway:
//  - buyers: each eval user reserves 1 unit of one hot product (honouring 429
//    Retry-After, giving up after 30 s), checks out, and polls the order to a
//    final state (a late webhook can take ~65 s: the payment timeout).
//  - browsers: a constant arrival rate on the product list (anonymous).
// 409 and 429 are correct answers, not errors: only 5xx and network errors count.
import http from "k6/http";
import { sleep } from "k6";
import exec from "k6/execution";
import { Counter, Trend } from "k6/metrics";
import { SharedArray } from "k6/data";

const G = __ENV.GATEWAY || "http://gateway:3000";
const USERS = Number(__ENV.USERS || 2000);
const STOCK = Number(__ENV.STOCK || 500);
const BROWSE_RPS = Number(__ENV.BROWSE_RPS || 1000);
const DURATION = __ENV.DURATION || "60s";
const STORE = __ENV.STORE || "s-load";
const PRODUCT = __ENV.PRODUCT; // unique per run, set by the wrapper

// Users come from POST /api/eval/setup, called by the wrapper. SharedArray keeps
// one read-only copy for all VUs (setup() data is copied into every VU: with
// 3000 VUs that ran out of memory).
const users = new SharedArray("users", () => JSON.parse(open("/load/results/users.json")).users);

const outcome = {};
for (const k of ["confirmed", "cancelled", "sold_out", "gave_up", "not_final", "error"]) outcome[k] = new Counter(`buyer_${k}`);
const shed = new Counter("reserve_429");
// First reserve attempt → 201 or 409, including server-side holds and Retry-After
// sleeps: what a buyer feels. (Per-request latency hides waits split into retries.)
const timeToAnswer = new Trend("time_to_answer", true);

http.setResponseCallback(http.expectedStatuses({ min: 200, max: 499 }));

export const options = {
  summaryTrendStats: ["avg", "med", "p(95)", "p(99)", "max"],
  scenarios: {
    buyers: { executor: "per-vu-iterations", vus: USERS, iterations: 1, maxDuration: "3m", exec: "buyer" },
    browsers: { executor: "constant-arrival-rate", rate: BROWSE_RPS, timeUnit: "1s", duration: DURATION,
      preAllocatedVUs: 100, maxVUs: 1000, exec: "browse" },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{name:products}": ["p(95)<300"],
    // the waiting room may hold a request up to 1 s (WAITING_ROOM_MAX_HOLD_MS) before processing it
    "http_req_duration{name:reserve}": ["p(95)<1500"],
    time_to_answer: ["p(95)<20000"],
    "http_req_duration{name:checkout}": ["p(95)<1000"],
    "http_req_duration{name:order}": ["p(95)<300"],
    // count>0 only makes k6 report these sub-metrics
    "http_reqs{scenario:browsers}": ["count>0"],
    "http_reqs{name:reserve}": ["count>0"],
  },
};

export function buyer() {
  const i = exec.scenario.iterationInTest;
  const u = users[i];
  const params = (name, extra = {}) => ({
    headers: { Authorization: `Bearer ${u.token}`, "Content-Type": "application/json", ...extra }, tags: { name } });

  http.get(`${G}/api/stores/${STORE}/products`, { tags: { name: "products" } });
  const body = JSON.stringify({ store_id: STORE, product_id: PRODUCT, qty: 1 });
  const started = Date.now();
  const giveUpAt = started + 30_000;
  let r;
  for (;;) {
    r = http.post(`${G}/api/cart/reserve`, body, params("reserve"));
    if (r.status !== 429) break;
    shed.add(1);
    if (Date.now() > giveUpAt) return outcome.gave_up.add(1);
    sleep(Number(r.headers["Retry-After"] || 1));
  }
  if (r.status === 201 || r.status === 409) timeToAnswer.add(Date.now() - started);
  if (r.status === 409) return outcome.sold_out.add(1);
  if (r.status !== 201) return fail("reserve", r);

  const c = http.post(`${G}/api/checkout`, JSON.stringify({ reservation_id: r.json("reservation_id") }),
    params("checkout", { "Idempotency-Key": `${PRODUCT}-${i}` }));
  if (c.status !== 201) return fail("checkout", c);
  const id = c.json("id");
  for (const end = Date.now() + 80_000; Date.now() < end;) {
    sleep(1);
    const status = http.get(`${G}/api/orders/${id}`, params("order")).json("status");
    if (status === "CONFIRMED") return outcome.confirmed.add(1);
    if (status === "CANCELLED") return outcome.cancelled.add(1);
  }
  outcome.not_final.add(1);
}

// Unexpected answers are counted and printed (for diagnosis), never retried blindly.
function fail(step, res) {
  outcome.error.add(1);
  console.warn(`buyer error: ${step} ${res.status} ${String(res.body).slice(0, 120)}`);
}

export function browse() {
  http.get(`${G}/api/stores/${STORE}/products`, { tags: { name: "products" } });
}

export function handleSummary(data) {
  const m = data.metrics;
  const v = (name, stat) => (m[name] ? m[name].values[stat] : 0);
  const p95 = (n) => Math.round(v(`http_req_duration{name:${n}}`, "p(95)"));
  const s = {
    product: PRODUCT, users: USERS, stock: STOCK, browse_rps_target: BROWSE_RPS,
    requests: v("http_reqs", "count"), rps_whole_run: Math.round(v("http_reqs", "rate")),
    // the browsing scenario's own throughput (requests over its fixed duration)
    rps_browse: Math.round(v("http_reqs{scenario:browsers}", "count") / parseInt(DURATION, 10)),
    reserve_requests: v("http_reqs{name:reserve}", "count"),
    error_rate: v("http_req_failed", "rate"),
    p95_ms: { products: p95("products"), reserve: p95("reserve"), checkout: p95("checkout"), order: p95("order"),
      time_to_answer: Math.round(v("time_to_answer", "p(95)")) },
    reserve_429: v("reserve_429", "count"),
    buyers: Object.fromEntries(Object.keys(outcome).map((k) => [k, v(`buyer_${k}`, "count")])),
    thresholds_ok: Object.values(m).every((x) => !x.thresholds || Object.values(x.thresholds).every((t) => t.ok)),
  };
  return { "/load/results/k6-summary.json": JSON.stringify(s, null, 2), stdout: JSON.stringify(s, null, 2) + "\n" };
}
