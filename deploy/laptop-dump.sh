#!/usr/bin/env bash
# Laptop side of the move: refuses unless the bot is safely stopped, then writes a pg_dump (custom format), a
# fingerprint of its contents and a checksum. See docs/DEPLOY.md §3.
#
#   ./deploy/laptop-dump.sh                       # docker compose database (container btc-trader-db-1)
#   ./deploy/laptop-dump.sh --retire              # also mark the laptop's live accounts disabled after the dump
#   options: --container NAME  --db NAME  --user NAME  --out DIR  --port PORT (laptop backend port, default 3000)
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTAINER=btc-trader-db-1 DB=trader DBUSER=trader OUT="$REPO_DIR/deploy/dumps" PORT=3000 RETIRE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --container) CONTAINER="$2"; shift 2 ;;
    --db) DB="$2"; shift 2 ;;
    --user) DBUSER="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --retire) RETIRE=1; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
die() { printf 'NOT DUMPED: %s\n' "$*" >&2; exit 1; }
psqlc() { docker exec -i "$CONTAINER" psql -U "$DBUSER" -d "$DB" -v ON_ERROR_STOP=1 -qAt "$@"; }

docker exec "$CONTAINER" pg_isready -U "$DBUSER" -q || die "database container $CONTAINER is not running (pnpm db:up)"

# 1. The laptop backend must be stopped: a running one could send an order after the dump.
if ss -ltnH "sport = :$PORT" 2>/dev/null | grep -q .; then
  die "something is listening on port $PORT (the laptop backend?). Stop it first (Ctrl+C in its terminal)"
fi
for pid in $(pgrep -f "dist/main.js" || true); do
  if [ "$(readlink -f "/proc/$pid/cwd" 2>/dev/null)" = "$REPO_DIR/server" ]; then die "the btc-trader backend (pid $pid) is running: stop it first"; fi
done

# 2. No account may be trading, and no order may be unresolved.
OPEN="(dispatch_pending OR status IN ('INTENT','SUBMITTING','NEW','PARTIALLY_FILLED','UNKNOWN','RECONCILING','REVIEW_REQUIRED'))"
active="$(psqlc -c "SELECT string_agg(name || ' (' || environment || ')', ', ') FROM live_accounts WHERE state='active'")"
[ -z "$active" ] || die "account(s) still ACTIVE: $active. Start the laptop backend, click Stop trading, wait for 'Paused', stop the backend, run this again"
open="$(psqlc -c "SELECT string_agg(client_order_id || ':' || status, ', ') FROM live_orders WHERE $OPEN")"
[ -z "$open" ] || die "unresolved order(s): $open. Let the laptop backend reconcile them (dashboard shows no 'Waiting for' line) first"

# 3. Dump + fingerprint + checksum.
mkdir -p "$OUT"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
DUMP="$OUT/btc-trader-$STAMP.dump"
docker exec "$CONTAINER" pg_dump -U "$DBUSER" -d "$DB" -Fc --no-owner --no-privileges >"$DUMP"
psqlc <"$REPO_DIR/deploy/summary.sql" >"$DUMP.summary"
(cd "$OUT" && sha256sum "$(basename "$DUMP")" >"$(basename "$DUMP").sha256")
echo "dump:        $DUMP ($(du -h "$DUMP" | cut -f1))"
echo "fingerprint: $DUMP.summary"
grep -E '^account' "$DUMP.summary" | sed 's/^/  /'

# 4. Optional: the laptop copy can never trade again (the dump above still has the accounts as they were).
if [ "$RETIRE" = 1 ]; then
  psqlc -c "UPDATE live_accounts SET state='disabled', pause_reason='moved to the VM on $STAMP', updated_at=now() WHERE state<>'disabled'" >/dev/null
  echo "laptop database: every live account set to disabled (the VM copy is unaffected)"
fi
cat <<EOF

Copy to the VM:
  scp "$DUMP" "$DUMP.summary" "$DUMP.sha256" ubuntu@<VM public IP>:~/
Then on the VM:
  cd ~/btc-trader && ./deploy/restore.sh ~/$(basename "$DUMP")
EOF
