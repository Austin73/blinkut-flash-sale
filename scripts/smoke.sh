#!/usr/bin/env bash
# Smoke test for the local stack: everything up, schema loaded, and
# readiness reacting correctly when Postgres goes down.
set -euo pipefail
cd "$(dirname "$0")/.."

APPS=(gateway catalog inventory checkout payment-mock notification)
fail() { echo "FAIL: $*"; exit 1; }
readyz() { # HTTP status of /readyz inside a service's container
  docker compose exec -T "$1" node -e \
    "fetch('http://localhost:3000/readyz').then(r=>console.log(r.status),()=>console.log(0))"
}

echo "== build and start, wait until every healthcheck passes"
docker compose up -d --build --wait --wait-timeout 180 || fail "stack did not become healthy"

echo "== every app is ready"
for app in "${APPS[@]}"; do
  [ "$(readyz "$app")" = 200 ] || fail "$app /readyz is not 200"
done

echo "== gateway reachable from the host"
curl -fsS "localhost:${GATEWAY_PORT:-8080}/readyz" >/dev/null || fail "gateway port not reachable"

echo "== gateway routes to catalog, and answers 502 while catalog is down"
products() { curl -s -o /dev/null -w '%{http_code}' "localhost:${GATEWAY_PORT:-8080}/api/stores/s1/products"; }
[ "$(products)" = 200 ] || fail "expected 200 from catalog through the gateway"
docker compose stop catalog >/dev/null 2>&1
[ "$(products)" = 502 ] || fail "expected 502 with catalog down"
docker compose up -d --wait catalog >/dev/null 2>&1

echo "== schema.sql was applied (13 tables)"
tables=$(docker compose exec -T postgres psql -U "${POSTGRES_USER:-blinkut}" -d blinkut -tAc \
  "SELECT count(*) FROM information_schema.tables
   WHERE table_schema IN ('inventory','checkout','catalog','notification')")
[ "$tables" = 13 ] || fail "expected 13 tables, found $tables"

echo "== seeded stock reaches the catalog, and a reserve shows up within 3 s"
G="localhost:${GATEWAY_PORT:-8080}"
available() { # p1's stock as the catalog reports it
  curl -s "$G/api/stores/s1/products" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
    const p=JSON.parse(s).find(x=>x.product_id==="p1");console.log(p?p.available:"none")})'
}
wait_for() { for _ in $(seq 30); do [ "$(available)" = "$1" ] && return 0; sleep 0.1; done; return 1; }
docker compose exec -T inventory node dist/apps/inventory/src/seed.js >/dev/null || fail "seed failed"
wait_for 50 || fail "catalog did not show the seeded stock (50) within 3 s, got $(available)"
reserve() { curl -s -o /dev/null -w '%{http_code}' -X POST "$G/api/cart/reserve" -H 'content-type: application/json' "$@" \
  -d '{"store_id":"s1","product_id":"p1","qty":2}'; }
[ "$(reserve -H 'X-User-Id: smoke')" = 401 ] || fail "reserve without a token must be 401 (X-User-Id alone is not trusted)"
TOKEN=$(curl -fsS -X POST "$G/api/eval/setup" -H 'content-type: application/json' \
  -d '{"store_id":"s1","product_id":"p1","stock":40,"users":1}' | node -e 'let s="";
  process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).users[0].token))') \
  || fail "eval setup failed (is EVAL_HOOKS=true in .env?)"
wait_for 40 || fail "eval setup's stock (40) did not reach the catalog within 3 s, got $(available)"
[ "$(reserve -H "Authorization: Bearer $TOKEN")" = 201 ] || fail "reserve with a valid token failed"
wait_for 38 || fail "catalog did not follow the reserve (38) within 3 s, got $(available)"

echo "== checkout saga end to end: every order final, the books balance"
P="saga$(date +%s)"
SUMMARY=$(node scripts/saga-e2e.mjs "$G" s1 "$P") || fail "saga run crashed"
echo "   $SUMMARY"
num() { node -e 'const o=JSON.parse(process.argv[1]);console.log(o[process.argv[2]]??0)' "$SUMMARY" "$1"; }
[ "$(num SOLD_OUT)" = 2 ] || fail "expected exactly 2 sold out for 10 buyers of 8 units"
[ $(( $(num CONFIRMED) + $(num CANCELLED) )) = 8 ] || fail "not every order reached CONFIRMED or CANCELLED"
sleep 1 # last events through the outbox
db() { docker compose exec -T postgres sh -c "psql -U \"\$POSTGRES_USER\" -d blinkut -tAc \"$1\""; }
[ "$(db "SELECT count(*) FROM inventory.reservations WHERE product_id = '$P' AND status = 'COMMITTED'")" = "$(num CONFIRMED)" ] \
  || fail "committed reservations differ from confirmed orders"
[ "$(db "SELECT s.available + coalesce(sum(r.qty) FILTER (WHERE r.status IN ('HELD','COMMITTED')), 0)
         FROM inventory.stock s LEFT JOIN inventory.reservations r USING (store_id, product_id)
        WHERE s.product_id = '$P' GROUP BY s.available")" = 8 ] || fail "available + held + committed is not 8"

echo "== every event written so far matches docs/events/*.schema.json"
C=$(mktemp)
node scripts/check-event-contracts.mjs >"$C" || { cat "$C"; fail "event contract broken"; }
echo "   $(python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(d["payloads_checked"],"payloads,",d["envelopes_checked"],"envelopes")' "$C")"

echo "== inventory down: the product list still answers"
docker compose stop inventory >/dev/null 2>&1
[ "$(curl -s -o /dev/null -w '%{http_code}' "$G/api/stores/s1/products")" = 200 ] || fail "catalog depends on inventory"
docker compose up -d --wait inventory >/dev/null 2>&1

echo "== inventory slow (frozen): the product list stays fast"
docker compose pause inventory >/dev/null
t=$(curl -s -o /dev/null -w '%{time_total}' "$G/api/stores/s1/products")
awk -v t="$t" 'BEGIN { exit !(t < 0.5) }' || { docker compose unpause inventory >/dev/null; fail "catalog took ${t}s while inventory was slow"; }
docker compose unpause inventory >/dev/null
echo "   product list: ${t}s"

echo "== Postgres down: inventory not ready, gateway still ready"
docker compose stop postgres >/dev/null
trap 'docker compose start postgres >/dev/null' EXIT
[ "$(readyz inventory)" = 503 ] || fail "inventory should be 503 without Postgres"
[ "$(readyz gateway)" = 200 ] || fail "gateway must not depend on Postgres"

echo "PASS"
