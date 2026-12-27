# Blinkut Flash Sale: Architecture

> Design plan. Update it to match what is actually built and working.

## Diagram

```mermaid
flowchart LR
  C[Client / tests] --> G[Gateway: JWT, rate limit, waiting room]
  G --> CAT[Catalog]
  G --> INV[Inventory]
  G --> CHK[Checkout]
  P[Mock payment] -- signed webhook --> G
  CHK -- hold for checkout, HTTP --> INV
  INV -- outbox --> B[(Redis Streams)]
  CHK -- outbox --> B
  B --> CAT
  B --> INV
  B --> CHK
  B --> P
  B --> N[Notification worker]
```

Stack: NestJS 11 (CommonJS; NestJS 12 is ESM-only and Jest cannot load it on Node 20), plain SQL with `pg` (no ORM), PostgreSQL 16 (one instance, one schema per service), Redis 7 (AOF on, `noeviction`), Docker Compose.
No service reads another service's tables.

## Status

> Last updated 2026-12-26. Built means tested; see Testing.

- **Built:** six NestJS apps with health checks; Compose stack; gateway routing; JWT auth at the gateway; `POST /api/eval/setup`; `POST /api/cart/reserve` with zero oversell proven under concurrency; expiry sweeper; outbox relays and stream consumers (shared base classes) with dedupe and dead-letter streams; Catalog read model and `GET /api/stores/:storeId/products`; **checkout saga end to end**: idempotent `POST /api/checkout`, mock payment provider, signed webhooks, commit/release in Inventory, payment timeout, refunds, `GET /api/orders/:id`, notification worker; **spike protection**: per-user rate limit, sold-out flag, waiting room for flash products, pool backpressure, Catalog cache; **load test** (k6, `scripts/load-test.sh`, results in `load/README.md`: 2,974 req/s browsing, 0 errors, oversell 0); **observability**: JSON logs with correlation IDs, RED and progress metrics, Prometheus, Grafana, Loki, AI ops MCP server; **DLQ replay tool** (G2); **contracts**: `docs/openapi.json` (OpenAPI 3.1) and `docs/events/*.schema.json` (JSON Schema), both checked against the running system. Measured reserve-to-catalog lag: 130–205 ms.
- **Chaos test (G1):** `node scripts/chaos-test.mjs` SIGKILLs Inventory mid-saga (no shutdown hooks), keeps it down 10 s, and also forces the mid-batch case (events delivered to `inventory-0` and never acked). After restart the consumer re-reads its own pending entries first (stable consumer name), the backlog drains in under 1 s, every order is final, confirmed = committed, stock balances, no dead letters, one notification per order and kind. Mutation: reading only `">"` leaves the backlog undrained forever.

## Deviations from the brief (agreed)

| Brief says                                      | We do                                                    | Why                                           |
| ----------------------------------------------- | -------------------------------------------------------- | --------------------------------------------- |
| Live deployment; eval hooks and load test on it | Local Compose only; `localhost:8080` is "the deployment" | Test/learning project                         |
| Public GitHub repo                              | Local repo only, for now                                 | Same                                          |
| (Silent on where price comes from)              | Inventory owns `price_paise`; reservation snapshots it   | Checkout must not charge from Catalog's cache |
| (Silent on where product names come from)       | Inventory owns `name` per store; emits `product.upserted` | Catalog needs name and price before stock    |
| (Silent on who serves `/api/eval/setup`)        | Gateway serves it; Inventory seeds via an internal route | Only the gateway holds `JWT_SECRET`           |
| (Silent on how Checkout talks to the provider)  | Checkout calls the mock's HTTP API from its own `order.created` consumer; the mock answers with webhooks | How real providers work; "charged once" from the provider's Idempotency-Key |

## Gateway

- Only public service. Routes by path prefix to the owning service (table below), path unchanged.
- Body parser off: bodies are streamed upstream byte for byte (webhook HMAC needs the raw body).
- Upstream down or refused: **502**. Slower than `PROXY_TIMEOUT_MS` (default 5000): **504**.
- `X-Correlation-Id`: kept only if it matches `^[A-Za-z0-9._-]{1,64}$`, else replaced with a UUID; echoed to the client.
- Does not wait for upstreams at start-up; a down service only affects its own routes.
- Never routes `/internal/*` (only the prefixes in its route table), so internal endpoints are unreachable from outside.

## Authentication

- JWT verified once, at the gateway (`apps/gateway/src/auth.ts`): `Authorization: Bearer <token>`, **HS256 only** (an `alg` from the token is never trusted, `alg: none` is rejected), expiry checked with 30 s clock tolerance, `sub` must match `^[A-Za-z0-9._:-]{1,64}$`. Tokens last 1 hour.
- `JWT_SECRET` is given to the gateway only: it alone can issue or verify tokens.
- On every request the gateway first **removes** any client-sent `X-User-Id` and `Authorization`; on a protected route it sets `X-User-Id` from the verified `sub`. Services never see the token (a bearer credential: fewer places to leak it from) and trust `X-User-Id` because only the gateway is reachable.
- Failure: **401** with `WWW-Authenticate: Bearer`; the service is never called.
- Hardening for later: services verify that a request came from the gateway (signed header or mTLS), so a compromised container inside the network cannot claim to be any user.

| Route                                                      | Auth                                     |
| ---------------------------------------------------------- | ---------------------------------------- |
| `POST /api/cart/reserve`, `POST /api/checkout`, `GET /api/orders/:id` | JWT required                   |
| `GET /api/stores/:storeId/products`                        | Public                                   |
| `POST /api/payments/webhook`                               | No JWT; HMAC signature (not built yet)   |
| `POST /api/eval/setup`                                     | No JWT; exists only when `EVAL_HOOKS=true` |
| `/healthz`, `/readyz`                                      | Public                                   |

## Eval hook

- `POST /api/eval/setup` `{store_id, product_id, stock, users}` → 200 `{users: [{id, token}]}`. Served by the gateway, only when `EVAL_HOOKS=true` (default false; otherwise 404 as if absent). Body read by the controller itself (the gateway's body parser is off), max 10 KB.
- Validation: ids `^[A-Za-z0-9._-]{1,64}$`, `stock` integer 0–1,000,000, `users` integer 1–10,000 (400 otherwise, and Inventory is not called).
- Step 1: `POST /internal/eval/seed` on Inventory (5 s timeout; 400 passed through, any other failure → 502). Inventory checks `EVAL_HOOKS` too, then calls `ProductService.upsert(..., { cancelHolds: true })`: name = `product_id`, price ₹100 (10000 paise).
- Step 2, only after the seed succeeded: `users` ids `eval-<uuid>`, each with a 1-hour token. No tokens for a half-done setup: on a re-run that would test stale stock and report wrong results.
- Reset semantics, one transaction: lock the stock row (`FOR UPDATE`, so no reserve can slip in), mark the product's `HELD` reservations `RELEASED` without returning their stock, upsert the stock row, write `product.upserted` and `stock.changed`. Without the lock, reserves racing a re-seed left 529 units for a 500 seed (caught by test). The sweeper takes locks in the opposite order (holds, then stock), so a deadlock (`40P01`) is possible; the upsert retries once. Cancelled holds emit no event.
- Measured: 10,000 users in 0.19 s (2.5 MB response).

## Health checks

- `/healthz` (liveness): process alive; checks no dependency, so an outage never triggers restarts.
- `/readyz` (readiness): pings only the dependencies the app has, via `HealthModule.register({ postgres, redis })`, 1 s timeout each, 503 if any is down. Gateway: Redis only.
- Compose healthchecks call `/readyz`; this is safe because Compose only uses them to order start-up. In Kubernetes, liveness must use `/healthz`.

## API

Contract: [`docs/openapi.json`](docs/openapi.json) (OpenAPI 3.1). `test/openapi.spec.ts` checks the endpoint list, security, status codes, headers and examples; the smoke test validates every real reserve, checkout and order response against it (an undocumented field fails it).

| Endpoint                                | Owner        | Notes |
| --------------------------------------- | ------------ | ----- |
| GET /api/stores/:storeId/products       | Catalog      | **Built.** 200 `[{product_id, name, price_paise, is_flash, available}]` sorted by name; `[]` for an unknown store. Read model only. Cache not built. `is_flash` from Inventory. Cached in Redis (see Spike protection) |
| POST /api/cart/reserve                  | Inventory    | **Built.** 201 `{reservation_id}`; 409 sold out; 404 not stocked; 400 bad input (`qty` integer 1–10); 401 no user; 429 + Retry-After: rate limited (gateway), waiting room (`{error: "waiting_room", position}`), overloaded |
| POST /api/checkout                      | Checkout     | **Built.** `{reservation_id}` + `Idempotency-Key` (1–128 of `[A-Za-z0-9._:-]`). 201 `{id, status: PENDING_PAYMENT, amount_paise, payment_due_at}`; a retry with the same key returns the identical stored response; same key, different body 422; reservation already has an order 409; reservation unknown/not yours 404, expired/not held 409; Inventory down 503 (nothing stored, retry allowed) |
| POST /api/payments/webhook              | Checkout     | **Built.** No JWT; `X-Signature` verified over the raw body (see Checkout saga). 200 accepted (also for duplicates); 401 bad signature or timestamp; 422 amount mismatch; 404 unknown order; 400 bad body |
| GET /api/orders/:id                     | Checkout     | **Built.** Owner only (someone else's: 404). `{id, status, amount_paise, refund_status, payment_due_at, created_at, updated_at}`. Clients poll it until CONFIRMED or CANCELLED |
| POST /api/eval/setup                    | Gateway      | **Built.** See Eval hook |
| POST /internal/eval/seed                | Inventory    | **Built.** Internal. 204; 400; 404 unless `EVAL_HOOKS=true` |
| POST /internal/reservations/:id/hold    | Inventory    | **Built.** Internal, called by Checkout. `{user_id}` → 200 `{reservation_id, store_id, product_id, qty, price_paise, expires_at}`; extends the lease to `PAYMENT_TIMEOUT_SECONDS + 30` s (never shortens); 404 unknown or not the owner; 409 expired or not HELD |
| POST /v1/payments, POST /v1/refunds     | payment-mock | **Built.** Internal (the provider's API). `Idempotency-Key` must equal `order_id`; 202 `{payment_id}` / `{refund_id}`, the same id on repeats; refund 404 unknown, 409 payment failed |

`/internal/*` and `/v1/*` are never routed by the gateway.

## Events

Contract: [`docs/events/`](docs/events/README.md), one JSON Schema per type plus the envelope. `scripts/check-event-contracts.mjs` (in the smoke test) validates every payload in both outbox tables (38,000+) and a sample of real stream envelopes. Optional fields added later (`is_flash`, `order.cancelled.user_id`) are optional in the schema because older events lack them.

Envelope (`libs/shared/src/events.ts`): `{event_id, type, version, occurred_at, correlation_id, key, payload}`. `version` is the schema version of the event type (1 for all today).

Keys: stock events use `store_id:product_id` (one product's events stay in order); saga events use `order_id` (one order's saga events stay in order). `product.upserted` is written before the `stock.changed` from the same transaction. Events record facts, not commands: consumers skip types they do not handle, and a consumer for which an event changes nothing treats it as a no-op.

| Type                        | Producer  | Payload                                                         | Consumers |
| --------------------------- | --------- | --------------------------------------------------------------- | --------- |
| product.upserted            | Inventory | store_id, product_id, name, price_paise, is_flash (optional, default false) | Catalog |
| stock.changed               | Inventory | store_id, product_id, available, stock_version                  | Catalog |
| reservation.expired         | Inventory | reservation_id                                                  | (none yet) |
| reservation.committed       | Inventory | order_id, reservation_id                                        | Checkout |
| reservation.commit_rejected | Inventory | order_id, reservation_id, reason (not_held, not_found, owner_mismatch) | Checkout |
| reservation.released        | Inventory | order_id, reservation_id                                        | (none yet) |
| order.created               | Checkout  | order_id, user_id, reservation_id, amount_paise, payment_due_at | Checkout (payment requester) |
| payment.succeeded           | Checkout  | order_id, reservation_id, user_id, payment_id                   | Inventory |
| order.confirmed             | Checkout  | order_id, user_id, amount_paise                                 | Notification |
| order.cancelled             | Checkout  | order_id, user_id, reservation_id, reason (payment_failed, payment_timeout, commit_rejected) | Inventory, Notification |
| refund.requested            | Checkout  | order_id, amount_paise (payment_id when known)                  | Checkout (refund requester) |

Provider webhooks (not stream events): `payment.succeeded`, `payment.failed`, `refund.succeeded`, each `{event_id, type, order_id, payment_id, amount_paise}` (+ `refund_id`).

## Consistency model

- **Stock and reservations: strongly consistent.** One Postgres transaction with a conditional update.
- **Catalog: eventually consistent**, target lag a few seconds.
- **Orders: eventually consistent** through an orchestrated saga owned by Checkout.

## Reserve

1. Gateway applies rate limit and waiting room (not built yet).
2. In one transaction: `UPDATE stock SET available = available - $qty, version = version + 1 WHERE store_id = $s AND product_id = $p AND available >= $qty RETURNING available, version, price_paise`.
3. No row updated: 404 if the store does not stock the product, else 409. Otherwise insert the reservation (status HELD, `price_paise` copied from stock, `expires_at = now() + RESERVATION_TTL_SECONDS`, default 120) and the `stock.changed` outbox row, then commit. Any error rolls all three back.
4. Price is integer paise, owned by Inventory (`stock.price_paise`). Checkout will charge the reservation's snapshot, never Catalog's cached price.
5. Expiry uses the database clock only (`now()`), for writing and comparing, so app clock skew cannot shorten or lengthen a hold.
6. `CHECK (available >= 0)` is a backstop: without the conditional `WHERE` it turns an oversell into a 500, but it cannot catch a lost update from a read-then-write.

## Expiry sweeper (Inventory)

- `setInterval` in every Inventory instance (`SWEEPER_INTERVAL_MS`, default 1000; 0 disables). Skips a tick while the previous one runs; errors are logged, never thrown.
- One transaction per batch (`SWEEPER_BATCH_SIZE`, default 100): claim `HELD` holds with `expires_at < now()` using `FOR UPDATE SKIP LOCKED`, set `RELEASED` (guarded by `status = 'HELD'`), add units back per product in a fixed order (no deadlocks between sweepers), write one `stock.changed` per product and one `reservation.expired` per hold.
- `SKIP LOCKED` is for throughput, not correctness: without it sweepers queue on each other's locks and hold idle pool connections. The row lock and the status guard prevent double releases; removing both was shown to double-release.
- Correctness never depends on the sweeper's timing: the checkout hold must itself check `status = 'HELD' AND expires_at > now()`.
- Sweeper events use correlation ID `sweep-<uuid>`; reservations do not store the original request's ID yet.

## Changing data

Every change to `inventory.stock` must go through code that writes its outbox events in the same transaction: `ProductService.upsert` (seed script and eval hook), `ReservationService.reserve`, and `returnStock()` (`apps/inventory/src/reserve/stock.ts`), the only path that gives units back, used by the `ExpirySweeper` and the saga's `order.cancelled` handler. A direct SQL write has no event, so Catalog never learns of it (seen in practice: it produced a poison message). Seed with `npm run seed` (calls `ProductService.upsert` for three demo products in store `s1`; it resets their stock, so demos and tests only). Hardening for later: one database user per service, and a resync command that re-emits `product.upserted` and `stock.changed` for every row.

## Checkout saga

Orchestrated by Checkout. Order states: `PENDING_PAYMENT → CONFIRMING → CONFIRMED`, or `→ CANCELLED` (with `refund_status` `REQUESTED → DONE` when money was taken). Every transition is a guarded `UPDATE … WHERE status = '<expected>'`, so of two racing events only one can win.

1. **Checkout request** (`CheckoutService`): stored key → replay. Else call Inventory `/hold` *before* any transaction (never hold a DB connection across HTTP; `/hold` is idempotent). Then one transaction: order (`PENDING_PAYMENT`, amount = Inventory's price × qty, `payment_due_at = now() + PAYMENT_TIMEOUT_SECONDS`), idempotency key, `order.created`. A concurrent twin blocks on the unique `reservation_id`, then replays the winner's response.
2. **Payment request** (`PaymentRequester`, group `checkout-payments`): `order.created` → if still `PENDING_PAYMENT`, `POST /v1/payments` with `Idempotency-Key = order_id`. Failures back off and retry; after the limit → `checkout-payments.dlq`, and the timeout cancels the order.
3. **Mock provider**: decides the outcome once (stored in Redis), sends a signed webhook after 0.5–3 s. Configurable: `PAYMENT_FAIL_RATE` 0.2, `PAYMENT_DUPLICATE_RATE` 0.1, `PAYMENT_LATE_RATE` 0.05 (arrives at timeout + 5 s). Retries non-2xx deliveries up to 5 times with backoff, re-signing each attempt with a fresh timestamp, same `event_id`. Scheduled webhooks are in memory: a restart loses them (covered by the timeout).
4. **Webhook** (`WebhookService`): verify `t=…,v1=…` over the raw bytes (`rawBody: true`), ±300 s, `timingSafeEqual`; parse the verified bytes. One transaction: lock the order, check the amount, record `payment_events.event_id` (duplicate → done), then:
   - `payment.succeeded` + PENDING_PAYMENT → CONFIRMING, `payment.succeeded` event.
   - `payment.succeeded` + CANCELLED → `refund_status = REQUESTED` (only if NULL), `refund.requested`.
   - `payment.failed` + PENDING_PAYMENT → CANCELLED, `order.cancelled`.
   - `refund.succeeded` → `refund_status = DONE`.
5. **Inventory** (`SagaConsumer`, group `inventory`): lock the reservation (same lock order as the sweeper). `payment.succeeded`: HELD → COMMITTED (an expired but unswept hold still commits: the units were never given back), else `commit_rejected`. `order.cancelled`: HELD → RELEASED + `returnStock()` (stock + qty, `stock.changed`) + `reservation.released`; already released → no-op.
6. **Results** (`SagaResultConsumer`, group `checkout`): `committed` + CONFIRMING → CONFIRMED, `order.confirmed`. `commit_rejected` + CONFIRMING → CANCELLED with refund REQUESTED, `refund.requested` + `order.cancelled`.
7. **Refund** (`RefundRequester`, group `checkout-refunds`): `refund.requested` → if still REQUESTED, `POST /v1/refunds` (`Idempotency-Key = order_id`). The provider's `refund.succeeded` webhook marks it DONE.
8. **Payment timeout** (`PaymentTimeoutSweeper`, every `PAYMENT_SWEEP_INTERVAL_MS` = 1000 in every instance): PENDING_PAYMENT past `payment_due_at` → CANCELLED + `order.cancelled` (`payment_timeout`), `FOR UPDATE SKIP LOCKED`, batches of 100. The inner query must filter on status, or cancelled rows fill every batch and the sweep starves.
9. **Notification** (group `notification`, starts at `$`): `order.confirmed` / `order.cancelled` → one structured log line per (order, kind), deduped in `notification.sent`.

**Timing rule:** the decision-maker times out first. Checkout's deadline is `PAYMENT_TIMEOUT_SECONDS` (60); Inventory's hold lasts that + 30 s, so stock is still held when Checkout gives up and releases it explicitly. A refund is then only needed for a payment that lands after our deadline.

## Races and failures

| Case                                   | Handling |
| -------------------------------------- | -------- |
| Payment succeeds as the hold expires   | Commit and release both require `HELD`; one wins. Release won → commit_rejected → cancel + refund. Tested (30 rounds). |
| Hold extension vs sweeper              | `/hold` is one guarded UPDATE; held or released, never both. Tested. |
| Timeout vs success webhook             | Both guarded on PENDING_PAYMENT; success after cancel → exactly one refund. Tested (30 rounds). |
| Order cancelled between status check and provider call | Accepted (cannot be atomic across systems); the late `payment.succeeded` is refunded. |
| Duplicate webhook / retries            | `payment_events.event_id` PK; guarded transitions are a second layer (tested: still correct without the dedupe). |
| Two different success events, cancelled order | `refund_status IS NULL` guard: one refund. |
| Same Idempotency-Key in parallel       | Unique (user_id, key) and reservation_id; the loser replays the stored response. Different body: 422. |
| Two keys, one reservation              | Unique `orders.reservation_id`: 409. |
| Provider down                          | Requesters back off and retry, then DLQ; the payment timeout cancels. |
| Duplicate stream event                 | `processed_events` in the same transaction as the effect (DB consumers); provider idempotency (HTTP consumers). |
| Events out of order                    | Catalog: `stock_version` guard. Saga: transitions guarded on the expected state. |
| Redis lost its data                    | Consumers recreate their groups on `NOGROUP`; replay comes from the outbox tables. |

## Events: delivery, ordering, replay

**Streams.** `<producer>.events.<p>` with `p = crc32(key) % 4` (built into Node's `zlib`). Trimmed with `XADD … MAXLEN ~ 100000`; replay comes from the outbox table, not Redis.

**Relays (`OutboxRelayBase` in `libs/shared`; Inventory `OutboxRelay`, Checkout `CheckoutRelay`).**
- Advisory lock ids are database-wide, so each relay has its own. Registry: **734001** Inventory, **734002** Checkout (990001 is used by a test). A shared id would leave one relay a permanent "standby": a silent stall.
- Runs in every instance, but only the holder of `pg_try_advisory_lock` publishes. The lock is session-level, so the leader keeps one dedicated pool connection; if the process or connection dies, Postgres frees the lock and a standby takes over. Released in `onModuleDestroy`, before the pool closes.
- No `SKIP LOCKED` here (unlike the sweeper): parallel relays would reorder events.
- Every `RELAY_INTERVAL_MS` (default 200): read up to 500 unpublished rows in `id` order, send them in one Redis pipeline, then set `published_at`. Publish first, mark second: a crash in between re-publishes (duplicate, fixable downstream) instead of losing the event (not fixable).
- Per-product order holds even though outbox ids do not match commit order across products: reserves on one product queue on its row lock, so each inserts its outbox row after the previous one committed.
- Capacity: about 2,500 events/s (500 per 200 ms). Higher throughput or lower lag later: adaptive polling or `LISTEN/NOTIFY`, not a faster fixed poll.

**Consumers (`StreamConsumerBase` in `libs/shared`).** Options: schema (dedupe table), group, producer, `startFrom`. DB-only consumers use the default `handle()` (dedupe + effect in one transaction); consumers whose effect is an HTTP call override `handle()` (status check outside any transaction, idempotent call, no dedupe). A `NOGROUP` error makes the next poll recreate the groups.

| Group               | Reads              | Kind            | New group starts at |
| ------------------- | ------------------ | --------------- | ------------------- |
| catalog             | inventory.events.* | builds state    | `0` (replay all) |
| inventory           | checkout.events.*  | builds state    | `0` |
| checkout            | inventory.events.* | builds state    | `0` |
| checkout-payments   | checkout.events.*  | HTTP side effect, guarded by order status | `0` |
| checkout-refunds    | checkout.events.*  | HTTP side effect, guarded by refund status | `0` |
| notification        | checkout.events.*  | side effect     | `$` (never act on old history) |

Rule: a consumer that builds state starts at `0`; one that acts on the world starts at `$`, unless it checks current state before acting.

**Dead letters (G2).** After `CONSUMER_MAX_ATTEMPTS` (5) a poison event is parked in `<group>.dlq` with its source stream, id, attempts and error, and the partition moves on. Tool, run inside the service's container (app context with timers off):

```bash
docker compose exec catalog node dist/apps/catalog/src/dlq.js list [group]
docker compose exec catalog node dist/apps/catalog/src/dlq.js replay <group> --all | <dlq-id>...
docker compose exec catalog node dist/apps/catalog/src/dlq.js discard <group> <dlq-id>...
```

Replay goes through the group's own `handle()`, so dedupe and guards apply; it never re-publishes to the main stream (that would reach every group). Applied or already-applied entries leave the DLQ; failing ones stay with the error reported (exit 1). Discard needs explicit ids. Same entry in catalog, inventory, checkout (three groups) and notification. First real use: the two step-3 poison events in `catalog.dlq` replayed after the product existed; the `stock_version` guard ignored them as stale, Catalog unchanged.

**Catalog consumer (`StreamConsumer`).**
- Consumer group `catalog`, created at id `0` with `MKSTREAM` (a new Catalog reads the whole stream). Stable `CONSUMER_NAME` (default `catalog-0`), so a restarted instance finds its own pending messages.
- Non-blocking `XREADGROUP` every `CONSUMER_INTERVAL_MS` (default 100): `BLOCK` would stall the shared Redis connection, including `/readyz`.
- Each stream is polled separately: own pending messages first (`0`), then new ones (`>`). A failure stops only that stream, so per-partition order is kept and one bad product does not stall the others.
- Each event: one transaction with `INSERT … processed_events ON CONFLICT DO NOTHING` (duplicate → skip), then the effect; `XACK` only after `COMMIT`. `stock.changed` applies only if `stock_version` is newer. `stock.changed` for an unknown product is an error (retry), never dropped.
- Poison messages: per-message attempt count (in memory) with per-stream exponential backoff (`CONSUMER_BACKOFF_MS` × 2ⁿ, max 5 s). After `CONSUMER_MAX_ATTEMPTS` (5) it is written to `catalog.dlq` (stream, id, attempts, error, event), acknowledged, and logged at ERROR. Infrastructure errors (Postgres codes 08/57P/53, connection refused or timed out) never count. Replay tool: not built (G2); inspect with `redis-cli XRANGE catalog.dlq - +`.
- **Limit:** Catalog must run as one instance. Several instances in one group would split a stream and break ordering; the fix is per-partition ownership (an advisory lock per partition).

Delivery is at least once end to end; with the idempotent consumer, each event is applied effectively once.

## Spike protection

A reserve passes these in order; each is cheaper than the next. All are hints in Redis: Postgres's conditional UPDATE still decides every sale, so each **fails open** (Redis slow > 100–200 ms or down → let the request through). An outage of a protection layer must never take the sale down.

| Layer | Where | How | Answer |
| ----- | ----- | --- | ------ |
| Rate limit | Gateway, after auth | Per-user token bucket, Lua in Redis (atomic, Redis's clock). `RATE_LIMIT_PER_SEC` 10, `RATE_LIMIT_BURST` 20. Public routes are not limited | 429 + Retry-After |
| Sold-out flag | Inventory | `soldout:<store>:<product>` set when stock hits 0 (not for "not enough for this qty"), TTL `SOLD_OUT_TTL_MS` 2000. Cleared by the relay's `afterPublish` when a committed `stock.changed` shows units | 409 without Postgres |
| Waiting room | Inventory, flash products only | Lua: first attempt takes a ticket (kept 10 min, so retries keep their place); `admitted` grows at `WAITING_ROOM_RATE` 150/s (below the ~170/s one hot row sustained in the load test), capped at issued + `WAITING_ROOM_BURST` (100 ms worth; idle time does not bank capacity). A turn due within `WAITING_ROOM_MAX_HOLD_MS` (1 s) is **waited for on the server** (Retry-After is whole seconds: everyone told "1" would return together), then the sold-out flag is checked again. Flash markers `flash:<store>:<product>` kept by the relay from `product.upserted` | 429 + Retry-After, `position` |
| Backpressure | Inventory | `pool.waitingCount >= MAX_POOL_WAITING` (50) → shed instead of queueing toward the 2 s connect timeout | 429, Retry-After jittered 1-3 s (synchronised retries re-overloaded the pool) |
| Catalog cache | Catalog | Cache-aside `catalog:<store>`, TTL `CATALOG_CACHE_TTL_MS` 2000. The consumer invalidates **after** its commit (also on duplicates). Redis failing → Postgres | — |

Rules learned: decide atomically where the data lives (a read-then-write bucket let 6 of 20 through a 3-token bucket); invalidate after commit, from the change stream (inside the transaction a reader can re-cache the old state); a TTL bounds the races that remain.

Catalog never calls Inventory: with Inventory frozen, the product list answered in 4 ms (smoke test).

Known gaps: if Redis loses its data, the flash markers are gone until the next upsert (waiting room off, fails open). Tune the numbers in the load test (M6).

## Observability

- **Built:** JSON logs (`JsonLogger`, one object per line: `ts, level, service, context, msg, correlation_id, …`). The correlation ID travels in `X-Correlation-Id` and event envelopes, and inside a service in `AsyncLocalStorage`: `requestContext()` middleware for HTTP (plus one access line per request: method, path, status, duration_ms; health checks not logged), the consumer base class for events. The mock provider echoes it on webhooks (like provider metadata), so one ID covers a whole saga: reserve → hold → checkout → payment → webhook → notification. Sweeper-started work has its own IDs (`payment-timeout-<uuid>`).
- **Metrics** (`prom-client`, private port `METRICS_PORT` 9100 in every app, never published or routed): RED histogram `http_request_duration_seconds{service, method, route, status}` (routes normalised: `/api/orders/:id`), Node process metrics, and progress gauges read at scrape time: `outbox_unpublished` / `outbox_oldest_unpublished_seconds{schema}`, `stream_consumer_lag` / `stream_dlq_length{group}`, `events_handled_total{group, type, outcome}`, `reserve_outcomes_total{outcome}` (tells waiting-room 429 from overload 429, cached 409 from DB 409), `orders{status}`, `orders_oldest_overdue_seconds` (sweeper health). Gauges sharing a query read one in-flight snapshot (prom-client collects concurrently).
- **Stack** (Compose): Prometheus `:9090` (5 s scrapes), Grafana `:3001` (dashboard "Blinkut flash sale", 12 panels, anonymous read-only), Loki `:3100` + Promtail (Docker socket; labels only `service`, `level`; `correlation_id` searched in the line: `{service=~".+"} | json | correlation_id="…"`).
- **AI ops** (`apps/ops-mcp`, MCP over stdio, registered in `.mcp.json`; build with `npm run build:ops-mcp`). Read-only tools: `incident_summary(at, service?, window_minutes)` (5xx ratio peaks by route, 5xx/429 counts, targets down, traffic drops, pipeline signals, top error logs with ids normalised and sample correlation IDs, rule-based observations), `trace_correlation_id`, `search_logs`, `query_metrics`. `scripts/incident-demo.sh` stops Inventory under checkout traffic and asks it: it reported `/api/checkout` 5xx at 100%, `inventory:9100` down, and `"inventory hold unreachable: fetch failed"` ×120.
- **Known limits:** a labelled counter does not exist until its first increment, so Prometheus misses the first burst on a new series (reserve outcomes are pre-created at 0; HTTP status series cannot all be). Promtail needs the Docker socket (local only). The MCP server trusts whoever runs it: it is read-only, but logs can contain user IDs.

## Testing

- `npm test`: unit tests, no Docker needed (health of all six apps, gateway routing, authentication, eval hook against a fake Inventory). Note: `ConfigModule.forRoot()` also reads the local `.env`; new tests set every variable they need themselves.
- `npm run test:db`: against the Compose Postgres on `127.0.0.1:${POSTGRES_HOST_PORT:-5433}` (fresh `blinkut_test` database per file) and Redis on `127.0.0.1:${REDIS_HOST_PORT:-6380}` database 1 (the stack uses 0), run in band. Covers schema rules, reserve, eval seed (reset cancels holds; reserves racing a re-seed keep available + held = seed), concurrency (200 parallel reserves on 10 units give exactly 10 successes, stock 0, versions 2–11), product upsert, sweeper (5 parallel sweepers release 50 holds exactly once), relay (order, envelope, at-least-once after a crash, leader failover), Catalog consumer (duplicates, stale versions, redelivery after a crash, poison messages and DLQ, infrastructure errors), and the products endpoint.
- Step 6 DB tests: rate limit (20 parallel from one user → exactly the burst), sold-out flag (409 proven to come from the flag), waiting room (fairness, idle cap), backpressure, catalog cache. `reserve-concurrency` turns shedding off: it tests the database guarantee at full contention.
- Step 5 DB tests: checkout idempotency (20 parallel twins), hold, payment mock (signatures, duplicates, late, retries, refunds), payment requester, webhook (raw bytes, ±301 s, tampering, duplicates, refund once), Inventory saga consumer, saga results and refunds, payment timeout, orders endpoint, notification, shared base classes (other schemas, `startFrom`, `NOGROUP`). Race tests count both outcomes.
- `scripts/smoke.sh`: whole stack in Compose; **checkout saga end to end** (`scripts/saga-e2e.mjs`: 10 buyers for 8 units, poll every order to a final state, then confirmed = committed and available + held + committed = 8; can take ~1 min when a webhook is late); readiness, schema loaded, gateway routing, Catalog outage (502), seed reaching the catalog, reserve with only `X-User-Id` rejected (401), eval setup's stock reaching the catalog and a reserve with its token showing up within 3 s, product list up with Inventory stopped, Postgres outage. Needs `EVAL_HOOKS=true` in `.env`.
- Tests wait for the app's Redis client to be ready (`redisReady`): with no offline queue, commands fail until it connects.
- Tests whose first failure was only "missing code" are checked by mutation: break the behaviour, see the test fail, restore. The unsafe read-then-write reserve oversold 200 of 200 on 10 units and is caught.
- `schema.sql` runs only on an empty volume; after changing it run `docker compose down -v` (no migration tool yet).

## Trade-offs

| Choice                      | Gain                | Cost                                                          |
| --------------------------- | ------------------- | ------------------------------------------------------------- |
| Redis Streams over Kafka    | Small, quick to run | Weaker durability; manual partitioning. Outbox allows replay. |
| Postgres row lock for stock | Simple and correct  | Hot rows limit throughput                                     |
| One Postgres, many schemas  | Cheap to host       | Shared failure point                                          |
| Orchestrated saga           | Easy to trace       | Checkout holds workflow knowledge                             |
| Polling relay and consumer  | Simple; batches under load | About 200 ms lag; queries even when idle               |
| Single active relay (advisory lock) | Per-product order, automatic failover | One relay's throughput; one pool connection held |
| In-memory DLQ attempt counts | No extra storage   | A restart gives a poison message up to 5 more tries           |

**At 10x**, the expected first limit is contention on hot stock rows. Next step: split stock into buckets or gate with an atomic Redis counter. Confirm with the load test.

**Connections.** HTTP keep-alive everywhere: the gateway proxies through a keep-alive agent, and every app keeps idle connections 65 s (`keepAliveLonger`), longer than its clients, so a client never sends on a socket the server is closing. Both found by the load test.
