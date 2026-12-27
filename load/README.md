# Load test (M6)

k6 0.57.0 in Docker on the Compose network, against the gateway. Run:

```bash
scripts/load-test.sh small                    # 300 buyers, 100 units, 300 req/s browsing, 20 s (the re-run version)
scripts/load-test.sh full                     # 3000 buyers, 1000 units, 1500 req/s browsing, 60 s
BROWSE_RPS=3000 scripts/load-test.sh full     # browsing at the 3,000 req/s that broke last year
```

Needs `EVAL_HOOKS=true`. Each run uses a new product (`load-<unix time>`) in store `s-load`.

**What it does.** Two k6 scenarios at once:

- **buyers**: one VU per eval user. Product list → reserve 1 unit (on 429, sleeps `Retry-After`; gives up after 30 s) → checkout with an `Idempotency-Key` → poll `GET /api/orders/:id` every second until CONFIRMED or CANCELLED (up to 80 s: a late webhook waits for the 60 s payment timeout).
- **browsers**: constant arrival rate on `GET /api/stores/s-load/products`.

**What counts as an error.** Only 5xx and network failures (`http_req_failed`). 409 (sold out) and 429 (rate limit, waiting room, overload) are correct answers. Unexpected buyer answers are counted and printed.

**Oversell** is checked from the database after the run, not by k6: `committed + held <= stock`, `available + held + committed = stock`, and confirmed orders = committed reservations. The script fails on any breach, or on a k6 threshold (p95: products 300 ms, reserve 500 ms, checkout 1 s, orders 300 ms; errors < 1%).

Each run writes `load/results/<mode>.json` (k6 summary + database check). Tokens are deleted after the run.

## Results on the deployment (2026-12-27)

Google Cloud VM e2-standard-4 (4 vCPU = 2 physical cores, 16 GB), us-central1, running all 12 containers **and** k6 (`sudo bash scripts/load-test.sh small` on the VM).

| Run                | Requests | Browse req/s | Error rate | p95 products | p95 reserve request | p95 time to answer | p95 checkout | Reserve 429s | Confirmed / cancelled / sold out | Oversell |
| ------------------ | -------- | ------------ | ---------- | ------------ | ------------------- | ------------------ | ------------ | ------------ | -------------------------------- | -------- |
| small (deployment) | 6,909    | 280          | 0          | 4,082 ms     | 1,259 ms            | 2.3 s              | 1,349 ms     | 28           | 79 / 21 / 200                    | **0**    |

Result file: [results/small.json](results/small.json). Database check after the run: stock 100, available 21, held 0, committed 79, confirmed orders 79: **oversell 0, books balance**. No errors, no buyer gave up, no order left unfinished.

**Thresholds breached:** p95 of the product list (4.1 s against 32 ms on the laptop) and of checkout (1.3 s). Correctness held; latency did not. The VM has 2 physical cores shared by k6, six Node services, Postgres, Redis and the log pipeline, against 18 on the laptop.

## Results (2026-12-26, one laptop: Docker Desktop, 18 CPUs, 8 GB; k6 shares the machine)

Result files: `results/laptop-small.json`, `results/laptop-full.json`, `results/laptop-full-3000rps.json`.

After the waiting-room smoothing (server-side hold up to 1 s, burst 100 ms, rate 150/s, sold-out re-check after the hold, jittered overload Retry-After).

| Run               | Requests | Browse req/s | Error rate | p95 products | p95 reserve request | p95 time to answer | p95 checkout | Reserve 429s | Confirmed / cancelled / sold out | Oversell |
| ----------------- | -------- | ------------ | ---------- | ------------ | ------------------- | ------------------ | ------------ | ------------ | -------------------------------- | -------- |
| small             | 7,162    | 300          | 0          | 32 ms        | 939 ms              | 2.0 s              | 61 ms        | 41           | 88 / 23 / 189                    | **0**    |
| full              | 106,801  | 1,486        | 0          | 205 ms       | 583 ms              | 17.0 s             | 460 ms       | 3,429        | 935 / 300 / 1,765                | **0**    |
| full, 3,000 req/s | 194,981  | 2,955        | 0          | 64 ms        | 611 ms              | 12.0 s             | 320 ms       | 3,592        | 939 / 305 / 1,756                | **0**    |

_Reserve request_ includes up to 1 s held in the waiting room. _Time to answer_ is per buyer: first attempt to 201 or 409, including holds and Retry-After sleeps (3,000 buyers queue at 150/s per flash product). The 3,000 req/s row was measured before the last two tuning changes (rate 150, jitter).

Reserve outcomes (Prometheus `reserve_outcomes_total`), full run: 1,235 reserved, 191 sold out by Postgres, 1,574 sold out from the flag (no DB), 2,797 waiting-room 429s, 632 overload 429s. Small run: 0 overload.

Cancelled orders are the mock provider's 20% failures and 5% late webhooks; their units went back on sale (confirmed + available = stock). No buyer gave up and no order was left unfinished.

## What the load test found (and fixed)

1. **k6 out of memory** (exit 137): `setup()` data is copied into every VU. Users now come from a file loaded with `SharedArray`.
2. **The gateway closed every connection** (`connection: close`): without a keep-alive agent, http-proxy asks upstreams to close and passes that back. 35% of requests failed as the load generator ran out of ports. Fix: a keep-alive agent. Product list p95 99 → 6 ms, reserve 520 → 187 ms.
3. **Keep-alive race** (80 `connection reset` on reserve, all in one second): buyers slept through `Retry-After` past Node's ~6 s idle close, then POSTed on a closing socket. Fix: `keepAliveLonger()` (65 s) in every app. Errors 80 → 0.

4. **The waiting room let a whole second in at once** (found by the metrics, not by k6: 58 "overloaded" in the small run). Retry-After is whole seconds, so everyone told "1" comes back together. Fix: hold short waits on the server and admit at the rate (burst 100 ms). Small run: 58 → 0.
5. **Held requests skipped the sold-out flag** (checked before the hold): 185 of 189 sold-outs hit Postgres. Fix: re-check after the hold: 172 of 189 now answered from the flag.
6. **Overload feedback loop**: admitted-then-shed buyers all retried on the same second and were shed again. Fix: jittered Retry-After (1-3 s): 1,133 → 632 sheds. The rest is the laptop's CPU (k6 and 12 containers on one machine; the hot row peaked at ~170 reserves/s, so the waiting-room rate is 150).

## Limits of these numbers

One machine runs the load generator and all services, so results are a floor for the design, not a capacity figure. Single instance of each service; the 3,000 req/s run is mostly cached reads, while reserve is deliberately limited to 200/s per flash product by the waiting room.
