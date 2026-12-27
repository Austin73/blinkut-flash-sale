#!/usr/bin/env bash
# Deploy the Compose stack to one Ubuntu VM (AWS EC2, Google Compute Engine...) over SSH.
# Usage: scripts/deploy.sh <host> [ssh-key]     e.g. scripts/deploy.sh 13.235.1.2 ~/.ssh/blinkut.pem
#   SSH_USER=blinkut scripts/deploy.sh ...      login name (default ubuntu, as on AWS; on Google Cloud: the name in your SSH key)
#   EVAL_HOOKS=false scripts/deploy.sh ...      turns the brief's test hook off (default: on)
#
# Copies the code with rsync, then runs scripts/server-setup.sh on the server
# (Docker, .env with secrets generated there, build, start, seed). Without an SSH
# key: git clone on the server and run scripts/server-setup.sh yourself (README).
set -euo pipefail
cd "$(dirname "$0")/.."
HOST=${1:?usage: scripts/deploy.sh <host> [ssh-key]}
KEY=${2:-$([ -f "$HOME/.ssh/blinkut.pem" ] && echo "$HOME/.ssh/blinkut.pem" || echo "$HOME/.ssh/blinkut")}
LOGIN=${SSH_USER:-ubuntu}
DIR=blinkut
SSH=(ssh -i "$KEY" -o StrictHostKeyChecking=accept-new "$LOGIN@$HOST")

echo "== 1/4 docker"
"${SSH[@]}" 'command -v docker >/dev/null || { sudo apt-get update -qq && sudo apt-get install -y -qq docker.io docker-compose-v2 >/dev/null; }; docker --version'

echo "== 2/4 code (no .env, node_modules, dist, tokens)"
rsync -az --delete -e "ssh -i $KEY -o StrictHostKeyChecking=accept-new" \
  --exclude .git --exclude node_modules --exclude dist --exclude .env \
  --exclude 'load/results/users.json' --exclude 'load/results/k6-summary.json' \
  ./ "$LOGIN@$HOST:$DIR/"

echo "== 3/4 setup on the server (scripts/server-setup.sh)"
"${SSH[@]}" "cd $DIR && EVAL_HOOKS=${EVAL_HOOKS:-true} bash scripts/server-setup.sh"

echo "== 4/4 reachable from here?"
curl -sf -m 10 -o /dev/null "http://$HOST/readyz" || { echo "FAIL: http://$HOST/readyz not reachable (firewall allows port 80?)"; exit 1; }
echo "== live: http://$HOST/api/stores/s1/products"
