#!/usr/bin/env bash
# Long-running SIMULATOR preview of the dashboard (never contacts Binance; the backend cannot open any non-loopback
# connection). PREVIEW_DIR is prepared by make-preview-env.cjs (disposable .env, synthetic credentials, *_test DB).
#   review/connection/preview.sh PREVIEW_DIR
set -euo pipefail
DIR=$(realpath "$1")
cd "$(dirname "$0")/../.."
val() { grep "^$1=" "$DIR/.env" | head -1 | cut -d= -f2-; }
DB=$(val DATABASE_URL); SIMURL=$(val LIVE_TESTNET_BASE_URL); PORT=$(val PORT)
[[ "$DB" == *_test ]] || { echo "refusing: DATABASE_URL must name a disposable *_test database"; exit 1; }
SIM_PORT=${SIMURL##*:} SIM_CREDENTIALS="$DIR/sim-credentials.json" node review/binance-sim-http.cjs > "$DIR/sim.log" 2>&1 &
# synthetic hourly candles up to the last closed hour (idempotent), so hourly ladders keep getting a decision bar
( while true; do DATABASE_URL="$DB" node review/connection/seed-candles.cjs >> "$DIR/candles.log" 2>&1 || true; sleep 600; done ) &
env -i PATH="$PATH" HOME="$HOME" node -r ./review/connection/offline-preload.cjs --env-file="$DIR/.env" dist/main.js > "$DIR/backend.log" 2>&1 &
echo "SIMULATOR PREVIEW on http://127.0.0.1:$PORT  (Spot Testnet -> $SIMURL; credentials file $DIR/.env)"
wait
