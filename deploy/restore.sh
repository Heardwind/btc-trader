#!/usr/bin/env bash
# VM side of the move: stops the backend, replaces the (empty) database with the laptop dump, and compares the
# restored contents with the laptop's fingerprint. Leaves the service STOPPED so you can check before it runs.
# See docs/DEPLOY.md §4.
#
#   ./deploy/restore.sh ~/btc-trader-YYYYmmdd-HHMMSS.dump            # expects .summary and .sha256 next to it
#   ./deploy/restore.sh DUMP --replace    # required when the VM database already holds live accounts or orders
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO_DIR/.env"
SERVICE=btc-trader
DUMP="${1:?usage: restore.sh DUMPFILE [--replace]}"
REPLACE=0; [ "${2:-}" = --replace ] && REPLACE=1
die() { printf 'NOT RESTORED: %s\n' "$*" >&2; exit 1; }

[ -f "$ENV_FILE" ] || die "$ENV_FILE missing: run ./deploy/setup.sh first"
[ -f "$DUMP" ] || die "no file $DUMP"
if [ -f "$DUMP.sha256" ]; then (cd "$(dirname "$DUMP")" && sha256sum -c --quiet "$(basename "$DUMP").sha256") || die "checksum mismatch: copy the dump again"; echo "checksum ok"; fi

DATABASE_URL="$(grep -E '^DATABASE_URL=' "$ENV_FILE" | tail -1 | cut -d= -f2-)"
read -r DB_USER DB_PORT DB_NAME < <(python3 - "$DATABASE_URL" <<'PY'
import sys, urllib.parse as u
p = u.urlparse(sys.argv[1]); print(u.unquote(p.username or ''), p.port or 5432, p.path.lstrip('/'))
PY
)
admin() { sudo -u postgres psql -p "$DB_PORT" -v ON_ERROR_STOP=1 -qAt "$@"; }

# Refuse to overwrite real data by accident.
existing="$(admin -d "$DB_NAME" -c "SELECT (SELECT count(*) FROM live_accounts) + (SELECT count(*) FROM live_orders)" 2>/dev/null || echo 0)"
if [ "${existing:-0}" != 0 ] && [ "$REPLACE" != 1 ]; then
  die "the VM database already has $existing live account/order row(s). Re-run with --replace to overwrite it"
fi

echo "stopping $SERVICE"
sudo systemctl stop "$SERVICE" 2>/dev/null || true
admin -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='$DB_NAME' AND pid<>pg_backend_pid()" >/dev/null
admin -c "DROP DATABASE IF EXISTS \"$DB_NAME\""
admin -c "CREATE DATABASE \"$DB_NAME\" OWNER \"$DB_USER\""
echo "restoring $DUMP"
PGPASSWORD="$(python3 -c 'import sys,urllib.parse as u;print(u.unquote(u.urlparse(sys.argv[1]).password or ""))' "$DATABASE_URL")" \
  pg_restore --exit-on-error --no-owner --no-privileges -h 127.0.0.1 -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" "$DUMP"

SUMMARY="$DUMP.summary"
if [ -f "$SUMMARY" ]; then
  VM_SUMMARY="$(mktemp)"
  PGPASSWORD="$(python3 -c 'import sys,urllib.parse as u;print(u.unquote(u.urlparse(sys.argv[1]).password or ""))' "$DATABASE_URL")" \
    psql -h 127.0.0.1 -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -qAt <"$REPO_DIR/deploy/summary.sql" >"$VM_SUMMARY"
  if diff -u "$SUMMARY" "$VM_SUMMARY"; then
    echo "fingerprint: IDENTICAL to the laptop ($(wc -l <"$SUMMARY") lines: rows per table, accounts, ledger, orders, fills, cash flows, candles, migrations)"
  else
    die "the restored data differs from the laptop fingerprint (diff above); the service stays stopped"
  fi
  rm -f "$VM_SUMMARY"
else
  echo "no $SUMMARY next to the dump: contents not compared"
fi

cat <<EOF

Restored. The service is STOPPED. Next:
  sudo systemctl start $SERVICE      # applies any newer migrations; production stays off (LIVE_PRODUCTION_ENABLED)
  ./deploy/verify.sh
EOF
