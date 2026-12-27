# Blinkut Flash Sale

A backend that sells a festival flash sale (20 hot products, 50,000 units, a spike at 8 PM) **without overselling**, and keeps the shelves and the app in step. Built with NestJS 11, PostgreSQL, Redis Streams and Docker Compose.

- Requirements: [docs/brief.md](docs/brief.md)
- Design and decisions: [ARCHITECTURE.md](ARCHITECTURE.md)
- API: [docs/openapi.json](docs/openapi.json) (OpenAPI 3.1) · Events: [docs/events/](docs/events/README.md)
- Load-test results: [load/README.md](load/README.md)

## Services

| Service | Role |
| --- | --- |
| gateway | The only public entry (`:8080`). JWT auth, correlation IDs, rate limiting, routes to the services |
| catalog | Read model of the product list (CQRS), updated from events, cached ~2 s |
| inventory | Source of truth for stock; reservations with a TTL; waiting room for flash products |
| checkout | Orders and the checkout saga (reserve → pay → commit, with compensations and refunds) |
| notification | Tells customers about confirmed and cancelled orders |
| payment-mock | A fake payment provider: slow, sometimes failing, signed webhooks |
| postgres, redis | Database (one schema per service) and event backbone (Redis Streams, outbox pattern) |
| prometheus, grafana, loki, promtail | Metrics, dashboards and logs |

## Prerequisites

| Tool | Needed for | Version tested |
| --- | --- | --- |
| [Docker Desktop](https://docs.docker.com/get-docker/) with Compose v2 | running everything | Compose 5.8 |
| Node.js 20+ and npm | tests and scripts only (the containers bring their own Node 24) | Node 20.20 |
| ~8 GB RAM for Docker | the full load test (normal running needs much less) | |

These ports must be free (each can be changed in `.env`): 8080 gateway, 5433 Postgres, 6380 Redis, 9090 Prometheus, 3001 Grafana, 3100 Loki. k6 needs no installation: the load test runs it in Docker.

## Run it locally

```bash
cp .env.example .env     # then replace every change-me (JWT_SECRET: openssl rand -hex 32)
npm install              # for tests and scripts
docker compose up -d --build --wait
bash scripts/smoke.sh    # end-to-end check: prints PASS
```

Set `EVAL_HOOKS=true` in `.env` to enable the test hook `POST /api/eval/setup`, which the smoke, load and chaos scripts use. Keep it `false` anywhere real: it creates users and stock.

| URL | What |
| --- | --- |
| http://localhost:8080 | the API |
| http://localhost:3001 | Grafana dashboard "Blinkut" (read-only without login; admin password in `.env`) |
| http://localhost:9090 | Prometheus |

### Try it

```bash
# Seed 10 units for 2 users and get their tokens
curl -s localhost:8080/api/eval/setup -H 'content-type: application/json' \
  -d '{"store_id":"s1","product_id":"demo","stock":10,"users":2}'
TOKEN=...   # one of the returned tokens

curl -s localhost:8080/api/stores/s1/products
curl -s localhost:8080/api/cart/reserve -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"store_id":"s1","product_id":"demo","qty":1}'
curl -s localhost:8080/api/checkout -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -H 'idempotency-key: my-first-order' -d '{"reservation_id":"<from reserve>"}'
curl -s localhost:8080/api/orders/<order id> -H "authorization: Bearer $TOKEN"
```

## Tests and checks

| Command | What it does |
| --- | --- |
| `npm test` | unit tests (no Docker needed) |
| `npm run test:db` | integration tests against the Compose Postgres and Redis (uses a separate `blinkut_test` database and Redis db 1) |
| `bash scripts/smoke.sh` | the running stack end to end: saga, event contracts, product list with Inventory frozen |
| `bash scripts/load-test.sh small` / `full` | k6 flash-sale load test, then checks oversell = 0 in the database (`BROWSE_RPS=3000` to push harder) |
| `node scripts/chaos-test.mjs` | SIGKILLs Inventory mid-saga and proves it recovers |
| `node scripts/check-event-contracts.mjs` | validates every stored event against [docs/events](docs/events/) |
| `bash scripts/incident-demo.sh` | breaks Inventory on purpose to try the ops MCP server |

Dead-letter queues (catalog, inventory, checkout, notification):

```bash
docker compose exec catalog node dist/apps/catalog/src/dlq.js list [group]
docker compose exec catalog node dist/apps/catalog/src/dlq.js replay <group> --all | <dlq-id>...
docker compose exec catalog node dist/apps/catalog/src/dlq.js discard <group> <dlq-id>...
```

Ops MCP server (Claude Code tools over Prometheus and Loki): `npm run build:ops-mcp`; it is registered in `.mcp.json` as `blinkut-ops`.

## Deploying (AWS EC2)

One Ubuntu VM runs the same Compose stack. Only the gateway is public, on port 80 (plain HTTP: fine for a test deployment, not for real users).

**In the AWS console** (once):

1. Billing → Budgets: a $5 monthly budget with an email alert.
2. EC2 → Launch instance: **Ubuntu 24.04**, **m7i-flex.large** (2 vCPU, 8 GB; or the largest type marked "Free tier eligible"; 1-2 GB is too small for 12 containers), **30 GB gp3**, a new key pair saved as `~/.ssh/blinkut.pem` (`chmod 400` it). Security group: SSH (22) from *My IP*, HTTP (80) from anywhere.
3. EC2 → Elastic IPs: allocate one and associate it with the instance (the address and DNS name then survive a stop/start).

**Without an SSH key** (Google Cloud's or AWS's browser SSH button), on the server:

```bash
git clone https://github.com/<you>/<repo>.git blinkut && cd blinkut
bash scripts/server-setup.sh                        # Docker, .env (secrets generated here), build, start, seed; prints the link
git pull && bash scripts/server-setup.sh            # later: deploy new code
EVAL_HOOKS=false bash scripts/server-setup.sh       # turn the test hook off after the evaluation
sudo bash scripts/load-test.sh small                # load test on the server itself (k6 shares its CPUs)
```

Google Cloud: an **e2-standard-2** VM (2 vCPU, 8 GB), Ubuntu 24.04, 30 GB disk, "Allow HTTP traffic" ticked, and its external IP promoted to static (VPC network → IP addresses). The link is `http://<external-ip>/api/stores/s1/products`.

**From your laptop, with an SSH key:**

```bash
scripts/deploy.sh <elastic-ip>                      # copies the code, then runs scripts/server-setup.sh there
# SSH_USER=<name> scripts/deploy.sh <ip> ~/.ssh/<key>   on Google Cloud (login name from your SSH key)
# == live: http://ec2-…compute.amazonaws.com/api/stores/s1/products
EVAL_HOOKS=false scripts/deploy.sh <elastic-ip>     # turn the test hook off after the evaluation
TARGET=<elastic-ip> scripts/load-test.sh small      # k6 here, oversell check on the server's database over SSH
ssh -i ~/.ssh/blinkut.pem -L 3001:127.0.0.1:3001 -L 9090:127.0.0.1:9090 ubuntu@<elastic-ip>   # Grafana, Prometheus
```

Secrets are generated on the server (`~/blinkut/.env`) and never leave it; `PAYMENT_WEBHOOK_SECRET` is the brief's test value. Re-running `deploy.sh` copies the code and rebuilds; it keeps `.env` and the database. The schema (`db/schema.sql`) is applied only when the Postgres volume is first created; later changes are in `db/migrations/` and are applied by hand. Back up with `pg_dump` if the data matters.

Running several instances of a service, or managed Postgres and Redis, needs changes first (see ARCHITECTURE.md): for example, stream consumer names are fixed per service today.

## Configuration

`.env.example` lists every setting. Tuning knobs (defaults in brackets), set as environment variables on the service:

| Variable | Service | Meaning |
| --- | --- | --- |
| `RATE_LIMIT_PER_SEC` [10], `RATE_LIMIT_BURST` [20] | gateway | per-user token bucket |
| `WAITING_ROOM_RATE` [150], `WAITING_ROOM_BURST` [rate/10], `WAITING_ROOM_MAX_HOLD_MS` [1000] | inventory | flash-product admission |
| `MAX_POOL_WAITING` [50] | inventory | shed reserves (429) when this many requests wait for a DB connection |
| `SOLD_OUT_TTL_MS` [2000] | inventory | sold-out flag lifetime |
| `CATALOG_CACHE_TTL_MS` [2000] | catalog | product-list cache |

## Project layout

```
apps/        one folder per service (+ ops-mcp)
libs/shared  outbox relay, stream consumer, logging, metrics, DLQ CLI
db/          schema.sql and migrations
docs/        brief, OpenAPI, event schemas
load/        k6 script and results
ops/         Prometheus, Grafana, Loki, Promtail config
scripts/     smoke, load, chaos, contract checks
test/        unit tests; test/db: integration tests
```
