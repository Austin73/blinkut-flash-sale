# Blinkut Flash Sale

A backend that sells a festival flash sale (20 hot products, 50,000 units, a spike at 8 PM) **without overselling**, and keeps the shelves and the app in step. Built with NestJS 11, PostgreSQL, Redis Streams and Docker Compose.

- Requirements: [docs/brief.md](docs/brief.md)
- Design and decisions: [ARCHITECTURE.md](ARCHITECTURE.md)
- API: [docs/openapi.json](docs/openapi.json) (OpenAPI 3.1) · Events: [docs/events/](docs/events/README.md)
- Load-test results: [load/README.md](load/README.md)

## Live

| What                                     | Link                                                  |
| ---------------------------------------- | ----------------------------------------------------- |
| API (base URL)                           | **https://34-71-57-108.sslip.io** (`GET /` lists the endpoints); plain `http://34.71.57.108` also works |
| Product list                             | https://34-71-57-108.sslip.io/api/stores/s1/products  |
| Dashboard (Grafana, read-only, no login) | http://34.71.57.108:3001/d/blinkut                    |

One Google Cloud VM (us-central1, static IP) runs the whole Compose stack, with **Caddy** in front of the gateway for HTTPS (a Let's Encrypt certificate for the free `sslip.io` name; no domain bought). The test hook is on (`EVAL_HOOKS=true`) and the webhook secret is the brief's test value.

### Test logins

There are no passwords: users and their tokens come from the brief's test hook. Each call seeds the stock and creates fresh users.

```bash
curl -s https://34-71-57-108.sslip.io/api/eval/setup -H 'content-type: application/json' \
  -d '{"store_id":"s1","product_id":"demo-1","stock":10,"users":2}'
# {"users":[{"id":"…","token":"eyJ…"},{"id":"…","token":"eyJ…"}]}
```

Send a token as `Authorization: Bearer <token>` (it lasts 1 hour). `GET /api/stores/:storeId/products` and the webhook need none. A full reserve → checkout → order run is under [Try it](#try-it); use `https://34-71-57-108.sslip.io` in place of `localhost:8080`.

## Feature status

| Brief item                                 | Status                                                                                                                                                                                                                                                                                                                                | Where                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| M1 Services and contracts                  | Done: 6 services, OpenAPI 3.1, 11 JSON Schema event contracts checked against live data, JWT at the gateway                                                                                                                                                                                                                           | `docs/openapi.json`, `docs/events/`, ARCHITECTURE.md         |
| M2 Inventory, zero oversell                | Done: one conditional `UPDATE` per reserve; reserve, commit, release, TTL sweeper; 200-buyer concurrency test                                                                                                                                                                                                                         | `apps/inventory`, `test/db/reserve-concurrency.spec.ts`      |
| M3 Checkout saga                           | Done: reserve → payment (mock: slow, failing, duplicate and late signed webhooks) → confirm; compensation, timeout, refunds; idempotent                                                                                                                                                                                               | `apps/checkout`, `apps/payment-mock`, `scripts/saga-e2e.mjs` |
| M4 Event-driven sync                       | Done: outbox, idempotent consumers, ordering per product (partitioned streams), read model within seconds, replay                                                                                                                                                                                                                     | `libs/shared`, `apps/catalog`                                |
| M5 Spike protection                        | Done: token-bucket rate limit, waiting room for flash products, pool backpressure, sold-out flag, catalog cache with invalidation; catalog stays up when inventory is frozen                                                                                                                                                          | ARCHITECTURE.md "Spike protection"                           |
| M6 Load test                               | Done, with a latency caveat: small run **on the deployment** ([load/results/small.json](load/results/small.json)): 280 browse req/s, error rate 0, **oversell 0**; p95 thresholds breached on the 2-core VM (product list 4.1 s, checkout 1.3 s). Full runs (up to 3,000 req/s, oversell 0) on a laptop: `load/results/laptop-*.json` | `load/`, [load/README.md](load/README.md)                    |
| M7 Observability and AI ops                | Done: JSON logs with correlation IDs, RED metrics, Grafana dashboard, Loki, an MCP server answering "why did checkout errors spike?"                                                                                                                                                                                                  | `ops/`, `apps/ops-mcp`, `scripts/incident-demo.sh`           |
| G1 Chaos test                              | Done: SIGKILLs Inventory mid-saga, proves recovery                                                                                                                                                                                                                                                                                    | `scripts/chaos-test.mjs`                                     |
| G2 Dead-letter queue + replay              | Done                                                                                                                                                                                                                                                                                                                                  | `libs/shared/src/dlq-cli.ts`                                 |
| Bonus (nearest store, restock, Kubernetes) | Not done                                                                                                                                                                                                                                                                                                                              |                                                              |

Known limits: Grafana is served over plain HTTP (port 3001); one VM (no redundancy); the MCP server runs on a laptop and reaches the server's Prometheus and Loki through an SSH tunnel.

## Services

| Service                             | Role                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------- |
| gateway                             | The only public entry (`:8080`). JWT auth, correlation IDs, rate limiting, routes to the services |
| catalog                             | Read model of the product list (CQRS), updated from events, cached ~2 s                           |
| inventory                           | Source of truth for stock; reservations with a TTL; waiting room for flash products               |
| checkout                            | Orders and the checkout saga (reserve → pay → commit, with compensations and refunds)             |
| notification                        | Tells customers about confirmed and cancelled orders                                              |
| payment-mock                        | A fake payment provider: slow, sometimes failing, signed webhooks                                 |
| postgres, redis                     | Database (one schema per service) and event backbone (Redis Streams, outbox pattern)              |
| prometheus, grafana, loki, promtail | Metrics, dashboards and logs                                                                      |

## Prerequisites

| Tool                                                                  | Needed for                                                      | Version tested |
| --------------------------------------------------------------------- | --------------------------------------------------------------- | -------------- |
| [Docker Desktop](https://docs.docker.com/get-docker/) with Compose v2 | running everything                                              | Compose 5.8    |
| Node.js 20+ and npm                                                   | tests and scripts only (the containers bring their own Node 24) | Node 20.20     |
| ~8 GB RAM for Docker                                                  | the full load test (normal running needs much less)             |                |

These ports must be free (each can be changed in `.env`): 8080 gateway, 5433 Postgres, 6380 Redis, 9090 Prometheus, 3001 Grafana, 3100 Loki. k6 needs no installation: the load test runs it in Docker.

## Run it locally

```bash
cp .env.example .env     # then replace every change-me (JWT_SECRET: openssl rand -hex 32)
npm install              # for tests and scripts
docker compose up -d --build --wait
bash scripts/smoke.sh    # end-to-end check: prints PASS
```

Set `EVAL_HOOKS=true` in `.env` to enable the test hook `POST /api/eval/setup`, which the smoke, load and chaos scripts use. Keep it `false` anywhere real: it creates users and stock.

| URL                   | What                                                                            |
| --------------------- | ------------------------------------------------------------------------------- |
| http://localhost:8080 | the API                                                                         |
| http://localhost:3001 | Grafana dashboard "Blinkut" (read-only without login; admin password in `.env`) |
| http://localhost:9090 | Prometheus                                                                      |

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

| Command                                    | What it does                                                                                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `npm test`                                 | unit tests (no Docker needed)                                                                                     |
| `npm run test:db`                          | integration tests against the Compose Postgres and Redis (uses a separate `blinkut_test` database and Redis db 1) |
| `bash scripts/smoke.sh`                    | the running stack end to end: saga, event contracts, product list with Inventory frozen                           |
| `bash scripts/load-test.sh small` / `full` | k6 flash-sale load test, then checks oversell = 0 in the database (`BROWSE_RPS=3000` to push harder)              |
| `node scripts/chaos-test.mjs`              | SIGKILLs Inventory mid-saga and proves it recovers                                                                |
| `node scripts/check-event-contracts.mjs`   | validates every stored event against [docs/events](docs/events/)                                                  |
| `bash scripts/incident-demo.sh`            | breaks Inventory on purpose to try the ops MCP server                                                             |

Dead-letter queues (catalog, inventory, checkout, notification):

```bash
docker compose exec catalog node dist/apps/catalog/src/dlq.js list [group]
docker compose exec catalog node dist/apps/catalog/src/dlq.js replay <group> --all | <dlq-id>...
docker compose exec catalog node dist/apps/catalog/src/dlq.js discard <group> <dlq-id>...
```

Ops MCP server (Claude Code tools over Prometheus and Loki): `npm run build:ops-mcp`; it is registered in `.mcp.json` as `blinkut-ops`.

## Deploying

**Live deployment:** `https://34-71-57-108.sslip.io` (Google Cloud, us-central1), for example [https://34-71-57-108.sslip.io/api/stores/s1/products](https://34-71-57-108.sslip.io/api/stores/s1/products); `http://34.71.57.108` serves the same API. The brief's test hook (`POST /api/eval/setup`) is on, and the webhook secret is the brief's test value.

One VM runs the same Compose stack as a laptop: Postgres and Redis are containers on it, so no managed database or cache is needed. Public: **Caddy** on ports 80 and 443 (HTTPS, see below), which forwards to the gateway on the VM's `127.0.0.1:8080`; and Grafana on 3001.

### Google Cloud (what the live deployment uses)

**In the console** (once):

1. Billing → Budgets & alerts: a $5 budget with an email alert. New accounts get a free-trial credit.
2. Compute Engine → VM instances → Create instance: **e2-standard-4** (4 vCPU, 16 GB: what the live VM uses; e2-standard-2 with 8 GB is the minimum, and 1-4 GB shared-core types freeze during the build), **Debian 13 or Ubuntu 24.04** (x86/64), **30 GB** balanced disk, Firewall: **Allow HTTP traffic** and **Allow HTTPS traffic** ticked.
3. VPC network → IP addresses: on the VM's **External** address, ⋮ → **Promote to static IP address**, so the link survives a stop/start.

**On the VM** (the **SSH** button on the instance page opens a terminal in the browser; no key needed):

```bash
sudo apt-get update && sudo apt-get install -y git      # Google's Debian image has no git
git clone https://github.com/<you>/blinkut-flash-sale.git && cd blinkut-flash-sale
bash scripts/server-setup.sh     # Docker, .env (secrets generated here), build, start, seed; prints the link
```

The first run takes about 10-15 minutes on 2 vCPUs (the six app images built in ~9 minutes). The script is safe to re-run; it keeps `.env` and the database.

| Task                                                    | On the VM, in the repo folder                                   |
| ------------------------------------------------------- | --------------------------------------------------------------- |
| Deploy new code                                         | `git pull && bash scripts/server-setup.sh`                      |
| Turn the test hook off after the evaluation             | `EVAL_HOOKS=false bash scripts/server-setup.sh`                 |
| Small load test (k6 runs on the VM and shares its CPUs) | `sudo bash scripts/load-test.sh small`                          |
| Caddy (HTTPS) logs, restart | `sudo docker logs caddy`, `sudo docker restart caddy` |
| Status, logs                                            | `sudo docker compose ps`, `sudo docker compose logs -f gateway` |
| Database shell                                          | `sudo docker compose exec postgres psql -U blinkut -d blinkut`  |

When finished: delete the VM (this deletes the database too) **and release the static IP**, which is billed while reserved even if unused.

### HTTPS with Caddy

Google gives VMs no DNS name, so the free `sslip.io` service supplies one: `34-71-57-108.sslip.io` resolves to `34.71.57.108`, and Caddy gets a Let's Encrypt certificate for it automatically (and renews it). On the live VM:

1. VM → Edit → Firewall: tick **Allow HTTPS traffic** → Save (port 443).
2. In the repo folder:

```bash
sed -i 's/^GATEWAY_PORT=.*/GATEWAY_PORT=127.0.0.1:8080/' .env   # gateway off port 80, reachable only through Caddy
sudo docker compose up -d gateway
cp ops/caddy/Caddyfile ~/Caddyfile                               # HTTPS for the sslip.io name; plain HTTP for the IP
sudo docker run -d --name caddy --restart unless-stopped --network host \
  -v ~/Caddyfile:/etc/caddy/Caddyfile:ro -v caddy_data:/data caddy:2
```

3. After a minute, `https://34-71-57-108.sslip.io` shows the API index. `http://34-71-57-108.sslip.io` redirects to HTTPS; `http://34.71.57.108` keeps working over HTTP.

Caddy runs as its own container, outside Compose, and restarts with the VM. For another IP, change the two names in `ops/caddy/Caddyfile`. `server-setup.sh` and `load-test.sh` read the gateway's port from `.env`, so they work with or without Caddy.

### Google Cloud from a laptop, with an SSH key

Instead of the browser SSH: create a key (`ssh-keygen -t ed25519 -f ~/.ssh/blinkut`), add `~/.ssh/blinkut.pub` to the VM (Edit → Security and access → SSH Keys; the comment at its end is the login name), then deploy from your laptop. No git is needed on the server: the code is copied with rsync. The same script works on any Ubuntu or Debian VM, for example AWS EC2 (login `ubuntu`, port 80 open in its security group).

```bash
SSH_USER=blinkut scripts/deploy.sh <ip> ~/.ssh/blinkut                    # copies the code, then runs scripts/server-setup.sh there
SSH_USER=blinkut EVAL_HOOKS=false scripts/deploy.sh <ip> ~/.ssh/blinkut   # turn the test hook off
SSH_USER=blinkut SSH_KEY=~/.ssh/blinkut TARGET=<ip> scripts/load-test.sh small   # k6 on your laptop, oversell check over SSH
ssh -i ~/.ssh/blinkut -L 9090:127.0.0.1:9090 -L 3100:127.0.0.1:3100 blinkut@<ip>  # Prometheus and Loki (for the MCP server)
```

### Good to know

- Secrets are generated on the server (`.env` in the repo folder) and never leave it.
- Postgres, Redis, Prometheus and Loki listen on the server's `127.0.0.1` only. Grafana is public on the live deployment (read-only anonymous viewers; see "Public dashboard" below); by default `server-setup.sh` keeps it private too.
- The schema (`db/schema.sql`) is applied only when the Postgres volume is first created; later changes are in `db/migrations/` and are applied by hand. Back up with `pg_dump` if the data matters.
- App health checks allow 60 s of warm-up: on a 2-vCPU VM, eight apps starting together right after a build needed more than the original 10 s.
- **Public dashboard:** in the server's `.env`, set `GRAFANA_PORT=3001` (instead of `127.0.0.1:3001`), run `sudo docker compose up -d grafana`, and allow TCP 3001 in the firewall (VPC network → Firewall → Create firewall rule: ingress, targets "All instances in the network", source `0.0.0.0/0`, TCP 3001). Anyone with the link then sees the metrics panels; anonymous viewers have Viewer rights only (no Explore, so no raw log search).
- Running several instances of a service, or managed Postgres and Redis, needs changes first (see ARCHITECTURE.md): for example, stream consumer names are fixed per service today.

## Configuration

`.env.example` lists every setting. Tuning knobs (defaults in brackets), set as environment variables on the service:

| Variable                                                                                     | Service   | Meaning                                                              |
| -------------------------------------------------------------------------------------------- | --------- | -------------------------------------------------------------------- |
| `RATE_LIMIT_PER_SEC` [10], `RATE_LIMIT_BURST` [20]                                           | gateway   | per-user token bucket                                                |
| `WAITING_ROOM_RATE` [150], `WAITING_ROOM_BURST` [rate/10], `WAITING_ROOM_MAX_HOLD_MS` [1000] | inventory | flash-product admission                                              |
| `MAX_POOL_WAITING` [50]                                                                      | inventory | shed reserves (429) when this many requests wait for a DB connection |
| `SOLD_OUT_TTL_MS` [2000]                                                                     | inventory | sold-out flag lifetime                                               |
| `CATALOG_CACHE_TTL_MS` [2000]                                                                | catalog   | product-list cache                                                   |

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

## AI usage log

Built with Claude Code as a pair programmer.

| Area           | AI                                                    | Me                                            |
| -------------- | ----------------------------------------------------- | --------------------------------------------- |
| Design         | Proposed the architecture and drafted ARCHITECTURE.md | Chose NestJS, reviewed and approved decisions |
| Code and tests | Wrote services, SQL, tests, k6 and chaos scripts      | Reviewed plans                                |
| Verification   | Ran tests, load and chaos runs                        | Decided what to ship                          |
| Deployment     | Wrote setup scripts and docs                          | Created the VM, deployed, published the       |

Problems found along the way (and their fixes) are listed in [load/README.md](load/README.md) under "What the load test found".