#!/usr/bin/env bash
# Flash-sale load test: k6 (Docker, on the Compose network) + an oversell check
# from the database. Usage: scripts/load-test.sh [small|full]
#   small: 300 buyers for 100 units, 300 req/s browsing for 20 s (the re-run version)
#   full : 3000 buyers for 1000 units, 1500 req/s browsing for 60 s
# BROWSE_RPS=3000 overrides the browsing rate (e.g. BROWSE_RPS=3000 scripts/load-test.sh full)
# TARGET=<host> runs k6 here against a deployed VM (scripts/deploy.sh) and checks
# its database over SSH (SSH_KEY, default ~/.ssh/blinkut.pem; SSH_USER, default ubuntu).
set -euo pipefail
cd "$(dirname "$0")/.."
MODE=${1:-small}
case $MODE in
  small) USERS=300;  STOCK=100;  BROWSE_RPS=${BROWSE_RPS:-300};  DURATION=20s ;;
  full)  USERS=3000; STOCK=1000; BROWSE_RPS=${BROWSE_RPS:-1500}; DURATION=60s ;;
  *) echo "usage: $0 [small|full]"; exit 2 ;;
esac
PRODUCT="load-$(date +%s)"
if [ -n "${TARGET:-}" ]; then
  G="http://$TARGET"; K6_NET=(); K6_GATEWAY=$G
  SSH=(ssh -i "${SSH_KEY:-$HOME/.ssh/blinkut.pem}" "${SSH_USER:-ubuntu}@$TARGET")
  db() { "${SSH[@]}" "cd blinkut && sudo docker compose exec -T postgres sh -c 'psql -U \"\$POSTGRES_USER\" -d blinkut -tA'" <<<"$1"; }
else
  GATEWAY_PORT=${GATEWAY_PORT:-$(grep -s '^GATEWAY_PORT=' .env | cut -d= -f2)} # 80 on a server set up by server-setup.sh
  GATEWAY_PORT=${GATEWAY_PORT##*:} # "127.0.0.1:8080" (gateway behind Caddy) -> 8080
  G="http://localhost:${GATEWAY_PORT:-8080}"; K6_NET=(--network "$(basename "$PWD")_default"); K6_GATEWAY=http://gateway:3000
  db() { docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d blinkut -tA' <<<"$1"; }
fi
mkdir -p load/results

curl -sf -X POST "$G/api/eval/setup" -H 'content-type: application/json' \
  -d "{\"store_id\":\"s-load\",\"product_id\":\"$PRODUCT\",\"stock\":$STOCK,\"users\":$USERS}" \
  > load/results/users.json || { echo "eval setup failed (EVAL_HOOKS=true?)"; exit 1; }

# --user: k6's image runs as an unprivileged user, which cannot write the summary
# into load/results on a Linux server (Docker Desktop on a Mac ignores this).
docker run --rm --user "$(id -u):$(id -g)" ${K6_NET[@]+"${K6_NET[@]}"} -v "$PWD/load:/load" -e GATEWAY="$K6_GATEWAY" \
  -e USERS=$USERS -e STOCK=$STOCK -e BROWSE_RPS=$BROWSE_RPS -e DURATION=$DURATION -e PRODUCT=$PRODUCT \
  grafana/k6:0.57.0 run --quiet /load/flash-sale.js || K6_EXIT=$?

read -r AVAILABLE HELD COMMITTED <<<"$(db "SELECT s.available,
  coalesce(sum(r.qty) FILTER (WHERE r.status = 'HELD'), 0), coalesce(sum(r.qty) FILTER (WHERE r.status = 'COMMITTED'), 0)
  FROM inventory.stock s LEFT JOIN inventory.reservations r USING (store_id, product_id)
  WHERE s.store_id = 's-load' AND s.product_id = '$PRODUCT' GROUP BY s.available" | tr '|' ' ')"
CONFIRMED=$(db "SELECT count(*) FROM checkout.orders o JOIN inventory.reservations r ON r.id = o.reservation_id
  WHERE r.product_id = '$PRODUCT' AND o.status = 'CONFIRMED'")
OVERSELL=$(( COMMITTED + HELD > STOCK ? COMMITTED + HELD - STOCK : 0 ))
BALANCED=$([ $((AVAILABLE + HELD + COMMITTED)) -eq $STOCK ] && echo true || echo false)

cat > load/results/$MODE.json <<JSON
{ "mode": "$MODE", "at": "$(date -u +%FT%TZ)",
  "k6": $(cat load/results/k6-summary.json),
  "db": { "stock": $STOCK, "available": $AVAILABLE, "held": $HELD, "committed": $COMMITTED,
          "confirmed_orders": $CONFIRMED, "oversell": $OVERSELL, "books_balance": $BALANCED } }
JSON
rm -f load/results/k6-summary.json load/results/users.json # tokens: never keep them
echo "== db: stock $STOCK, available $AVAILABLE, held $HELD, committed $COMMITTED, confirmed orders $CONFIRMED"
echo "== oversell: $OVERSELL, books balance: $BALANCED   (report: load/results/$MODE.json)"
[ "$OVERSELL" -eq 0 ] && [ "$BALANCED" = true ] && [ "$CONFIRMED" -eq "$COMMITTED" ] || { echo "FAIL: stock invariant broken"; exit 1; }
[ "${K6_EXIT:-0}" -eq 0 ] || { echo "FAIL: k6 thresholds breached (exit $K6_EXIT)"; exit 1; }
echo PASS