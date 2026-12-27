#!/usr/bin/env bash
# Creates a real incident, then asks the AI ops MCP server about it.
# 40 buyers reserve; Inventory is stopped; they check out (Checkout cannot hold
# their reservations: 503s); Inventory comes back. Then incident_summary(T).
# Needs the stack up with EVAL_HOOKS=true, and: npm run build:ops-mcp
set -euo pipefail
cd "$(dirname "$0")/.."
G=localhost:8080; P="incident-$(date +%s)"
USERS=$(curl -sf -X POST $G/api/eval/setup -H 'content-type: application/json' \
  -d "{\"store_id\":\"s1\",\"product_id\":\"$P\",\"stock\":100,\"users\":40}")
TOKENS=$(echo "$USERS" | python3 -c 'import json,sys;print(" ".join(u["token"] for u in json.load(sys.stdin)["users"]))')
BODY=$(printf '{"store_id":"s1","product_id":"%s","qty":1}' "$P") # a variable: no brace expansion
RIDS=()
for t in $TOKENS; do
  RID=$(curl -s -X POST $G/api/cart/reserve -H "authorization: Bearer $t" -H 'content-type: application/json' -d "$BODY" \
    | python3 -c 'import json,sys;print(json.load(sys.stdin)["reservation_id"])')
  RIDS+=("$t:$RID")
done
echo "== 40 reserved; stopping inventory"
docker compose stop inventory >/dev/null 2>&1
T=$(date -u +%FT%TZ)
for i in $(seq 1 3); do # a few retries each, like real clients
  for pair in "${RIDS[@]}"; do
    curl -s -o /dev/null -X POST $G/api/checkout -H "authorization: Bearer ${pair%%:*}" -H "idempotency-key: $P-${pair##*:}" \
      -H 'content-type: application/json' -d "$(printf '{"reservation_id":"%s"}' "${pair##*:}")" &
  done; wait; sleep 5
done
echo "== incident at $T; starting inventory again"
docker compose start inventory >/dev/null 2>&1
sleep 25 # let Prometheus scrape and Promtail ship
echo "== asking blinkut-ops: incident_summary(at=$T, service=checkout)"
node -e '
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
(async () => {
  const client = new Client({ name: "incident-demo", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: "node", args: ["dist/apps/ops-mcp/src/main.js"] }));
  const r = await client.callTool({ name: "incident_summary", arguments: { at: process.argv[1], service: "checkout", window_minutes: 3 } });
  console.log(r.content[0].text);
  await client.close();
})();' "$T"
