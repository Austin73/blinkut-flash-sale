#!/usr/bin/env bash
# Run ON the server (Ubuntu or Debian), inside the cloned repo: bash scripts/server-setup.sh
#   EVAL_HOOKS=false bash scripts/server-setup.sh   turns the brief's test hook off (default: on)
# Safe to re-run after `git pull`: rebuilds, keeps .env and the database.
#
# First run: installs Docker (Ubuntu packages, or Docker's installer on Debian) and writes .env with fresh random
# secrets generated here, so they never leave the server.
# Public: only the gateway, on port 80 (plain HTTP). Prometheus, Grafana and Loki
# listen on the server's 127.0.0.1 (open them with an SSH tunnel, see README).
set -euo pipefail
cd "$(dirname "$0")/.."
EVAL_HOOKS=${EVAL_HOOKS:-true}

echo "== 1/4 docker"
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  . /etc/os-release
  if [ "$ID" = ubuntu ]; then
    sudo apt-get update -qq && sudo apt-get install -y -qq docker.io docker-compose-v2 >/dev/null
  else # Debian (Google Cloud's default image) and others: Docker's official installer, Compose included
    curl -fsSL https://get.docker.com | sudo sh >/dev/null
  fi
fi
docker --version && docker compose version
command -v openssl >/dev/null || sudo apt-get install -y -qq openssl >/dev/null # minimal images may lack it (secrets below)

echo "== 2/4 .env (created once; only EVAL_HOOKS is updated later)"
if [ ! -f .env ]; then
  (umask 077; cat > .env <<ENV
POSTGRES_USER=blinkut
POSTGRES_PASSWORD=$(openssl rand -hex 24)
JWT_SECRET=$(openssl rand -hex 32)
GRAFANA_ADMIN_PASSWORD=$(openssl rand -hex 16)
# The brief's test value, required on the deployment
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
EVAL_HOOKS=$EVAL_HOOKS
# Public: the gateway only. The rest stays on the server's loopback (Postgres and
# Redis are bound to 127.0.0.1 by docker-compose.yml itself).
GATEWAY_PORT=80
PROMETHEUS_PORT=127.0.0.1:9090
GRAFANA_PORT=127.0.0.1:3001
LOKI_PORT=127.0.0.1:3100
ENV
  )
  echo "   new .env written (secrets generated here)"
else
  sed -i "s/^EVAL_HOOKS=.*/EVAL_HOOKS=$EVAL_HOOKS/" .env
fi
echo "   EVAL_HOOKS=$(grep ^EVAL_HOOKS= .env | cut -d= -f2)"

echo "== 3/4 build and start (the first build takes 5-10 minutes)"
sudo docker compose up -d --build --wait --wait-timeout 300 >/dev/null
sudo docker compose exec -T inventory node dist/apps/inventory/src/seed.js >/dev/null
sudo docker compose ps --format '   {{.Service}}: {{.Status}}'

echo "== 4/4 check"
# The gateway's own port ("80", or "127.0.0.1:8080" when Caddy serves 80/443 in front).
GW=$(grep '^GATEWAY_PORT=' .env | cut -d= -f2); GW=${GW##*:}
curl -sf -o /dev/null "http://localhost:$GW/readyz" || { echo "FAIL: gateway not answering on port $GW"; exit 1; }
# Public address from the cloud's metadata service: Google Cloud (external IP),
# then AWS (public DNS name, IMDSv2). Each fails quietly elsewhere.
ADDR=$(curl -sf -m 2 -H "Metadata-Flavor: Google" \
  http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip ||
  { T=$(curl -sf -m 2 -X PUT http://169.254.169.254/latest/api/token -H "X-aws-ec2-metadata-token-ttl-seconds: 60") &&
    curl -sf -m 2 -H "X-aws-ec2-metadata-token: $T" http://169.254.169.254/latest/meta-data/public-hostname; } ||
  echo "<external-ip>")
echo "== live: http://$ADDR/api/stores/s1/products   (if it doesn't open: is HTTP allowed in the firewall?)"