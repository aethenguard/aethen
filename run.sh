#!/usr/bin/env bash
# One command to run everything: check Node, install dependencies, start the server,
# seed demo data (first run only), then open the dashboard in the browser.
#   bash run.sh
set -euo pipefail
cd "$(dirname "$0")"
URL="http://localhost:${PORT:-5940}"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Install Node.js 22.18 or newer from https://nodejs.org"; exit 1
fi
NODE_VER=$(node -p 'process.versions.node')
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)'; then
  echo "Node $NODE_VER is too old; 22.18 or newer is required. Update from https://nodejs.org"; exit 1
fi
echo "Node $NODE_VER ok"

if [ ! -d node_modules ]; then
  echo "Installing dependencies (first run only)..."
  npm install --no-audit --no-fund
fi

FRESH=0; [ -f data/aethen.db ] || [ -f data/vigil.db ] || FRESH=1

node src/server.ts &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null' EXIT INT TERM

for i in $(seq 1 40); do
  curl -fs "$URL/api/status" >/dev/null 2>&1 && break
  sleep 0.25
done
if ! curl -fs "$URL/api/status" >/dev/null 2>&1; then
  echo "The server did not start. Port ${PORT:-5940} may already be in use."; exit 1
fi

if [ "$FRESH" = 1 ]; then
  echo "Seeding demo data..."
  node src/demo-agent.ts || true
fi

echo
echo "Server running at $URL  (dashboard: $URL/app/)"
echo "Press Ctrl+C to stop."
(xdg-open "$URL/app/" >/dev/null 2>&1 || true) &
wait $SERVER_PID
