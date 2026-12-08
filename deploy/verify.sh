#!/usr/bin/env bash
# Read-only health check of the VM deployment. Prints no secrets (key values are never shown, only whether they are
# set). Exit code 1 if any check FAILs. See docs/DEPLOY.md §5.
#
#   ./deploy/verify.sh
set -uo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO_DIR/.env"
SERVICE=btc-trader
FAILS=0
pass() { printf '  PASS  %s\n' "$*"; }
warn() { printf '  WARN  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; FAILS=$((FAILS + 1)); }
envval() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2-; }

echo "== service"
if systemctl is-active --quiet "$SERVICE"; then
  pass "$SERVICE is active (since $(systemctl show -p ActiveEnterTimestamp --value "$SERVICE"); restarts: $(systemctl show -p NRestarts --value "$SERVICE"))"
else fail "$SERVICE is not running (sudo systemctl start $SERVICE; journalctl -u $SERVICE -n 50)"; fi
systemctl is-enabled --quiet "$SERVICE" && pass "$SERVICE starts at boot" || fail "$SERVICE is not enabled at boot"
n="$(pgrep -fc "$REPO_DIR/.env dist/main.js" || true)"
[ "${n:-0}" -le 1 ] && pass "backend processes: ${n:-0}" || fail "backend processes: $n (exactly one expected)"

echo "== network (only SSH may be reachable from outside)"
[ -f "$ENV_FILE" ] || { fail "$ENV_FILE missing"; exit 1; }
[ "$(stat -c %a "$ENV_FILE")" = 600 ] && pass ".env mode 600" || fail ".env mode $(stat -c %a "$ENV_FILE") (chmod 600 $ENV_FILE)"
[ "$(envval HOST)" = 127.0.0.1 ] && pass "HOST=127.0.0.1 in .env" || fail "HOST is not 127.0.0.1 in .env"
DATABASE_URL="$(envval DATABASE_URL)"
read -r DB_USER DB_PASS DB_PORT DB_NAME < <(python3 - "$DATABASE_URL" <<'PY'
import sys, urllib.parse as u
p = u.urlparse(sys.argv[1]); print(u.unquote(p.username or ''), u.unquote(p.password or ''), p.port or 5432, p.path.lstrip('/'))
PY
)
for port in 3000 "$DB_PORT"; do
  addrs="$(ss -ltnH "sport = :$port" | awk '{print $4}' | sort -u | tr '\n' ' ')"
  if [ -z "$addrs" ]; then warn "nothing listens on port $port"
  elif echo "$addrs" | tr ' ' '\n' | grep -v '^$' | grep -qvE '^(127\.0\.0\.1|\[::1\]):'; then fail "port $port listens on a public address: $addrs"
  else pass "port $port on localhost only ($addrs)"; fi
done
if curl -fsS -o /dev/null http://127.0.0.1:3000/api/live; then pass "dashboard API answers on http://127.0.0.1:3000"; else warn "dashboard API not answering (service starting?)"; fi

echo "== trading switches"
gate="$(envval LIVE_PRODUCTION_ENABLED)"
[ "$gate" = true ] && warn "LIVE_PRODUCTION_ENABLED=true: production orders are allowed for ACTIVE accounts" || pass "LIVE_PRODUCTION_ENABLED is off (${gate:-unset})"
for e in PRODUCTION TESTNET; do
  set_=""; for f in API_KEY API_SECRET PRIVATE_KEY KEY_FILE; do [ -n "$(envval "BINANCE_${e}_$f")" ] && set_="$set_ $f"; done
  echo "  info  Binance $e credentials in .env:${set_:- none}"
done

export PGPASSWORD="$DB_PASS"
q() { psql -h 127.0.0.1 -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -qAt -F ' | ' -c "SET TIME ZONE 'UTC'" -c "$1" 2>&1; }
echo "== database"
if ! q "select 1" >/dev/null; then fail "cannot connect to $DB_NAME"; echo "$FAILS check(s) failed"; exit 1; fi
pass "connected to $DB_NAME on 127.0.0.1:$DB_PORT ($(q "select pg_size_pretty(pg_database_size(current_database()))"), last migration $(q "select max(name) from schema_migrations"))"

echo "== live accounts"
accts="$(q "SELECT name, environment, strategy_id, state, COALESCE(to_char(activated_at,'YYYY-MM-DD HH24:MI'),'never activated'),
  COALESCE(to_char(last_cycle_at,'YYYY-MM-DD HH24:MI'),'-'), COALESCE(to_char((to_jsonb(a)->>'holdings_synced_at')::timestamptz,'YYYY-MM-DD HH24:MI'),'-'),
  COALESCE(to_jsonb(a)->>'holdings_error','-') FROM live_accounts a ORDER BY id")"
if [ -z "$accts" ]; then warn "no live accounts (connect Binance in the dashboard)"; else
  echo "  name | env | strategy | state | activated | last cycle | holdings synced | holdings error"
  echo "$accts" | sed 's/^/  /'
  active="$(q "SELECT string_agg(name, ', ') FROM live_accounts WHERE state='active'")"
  [ -z "$active" ] && pass "no account is ACTIVE (nothing can trade until you click Start)" || warn "ACTIVE account(s): $active"
fi

echo "== balances"
echo "  ledger (what the bot booked):"
q "SELECT '    ' || a.name || ' ' || l.asset || ' ' || l.qty FROM live_ledger l JOIN live_accounts a ON a.id=l.account_id ORDER BY a.id, l.asset" | grep . || echo "    (empty)"
echo "  Spot holdings (last read from Binance):"
q "SELECT '    ' || a.name || ' ' || (h->>'asset') || ' total ' || (h->>'total') FROM live_accounts a, jsonb_array_elements(CASE WHEN jsonb_typeof(to_jsonb(a)->'holdings')='array' THEN to_jsonb(a)->'holdings' ELSE '[]'::jsonb END) h
   WHERE (h->>'total') !~ '^0(\.0*)?$' OR h->>'asset' IN ('BTC','USDT') ORDER BY a.id, 1" | head -40 | grep . || echo "    (none synced yet)"

echo "== orders"
OPEN="(dispatch_pending OR status IN ('INTENT','SUBMITTING','NEW','PARTIALLY_FILLED','UNKNOWN','RECONCILING','REVIEW_REQUIRED'))"
echo "  $(q "SELECT count(*) || ' order(s), ' || (SELECT count(*) FROM live_fills) || ' fill(s), ' || (SELECT count(*) FROM live_cash_flows) || ' cash flow(s)' FROM live_orders")"
q "SELECT '    ' || to_char(created_at,'YYYY-MM-DD HH24:MI') || ' ' || client_order_id || ' ' || side || ' ' || symbol || ' ' || status || ' executed ' || COALESCE(executed_qty::text,'0')
   FROM live_orders ORDER BY id DESC LIMIT 5"
open="$(q "SELECT string_agg(client_order_id || ':' || status, ', ') FROM live_orders WHERE $OPEN")"
[ -z "$open" ] && pass "no unresolved order" || warn "unresolved order(s): $open (the scheduler reconciles them; Start waits for them)"

echo "== H2 price history (Binance BTCUSDT 1h; H2 needs the last 2424 hourly bars up to the latest daily close)"
q "SELECT '  stored: ' || count(*) || ' bars, ' || to_char(min(open_time),'YYYY-MM-DD') || ' .. ' || to_char(max(open_time),'YYYY-MM-DD HH24:MI') FROM candles WHERE venue='binance' AND symbol='BTCUSDT' AND interval='1h'"
read -r have dcbar < <(q "WITH dc AS (SELECT date_trunc('day', now()) - interval '1 hour' t)
  SELECT count(*), bool_or(open_time = dc.t) FROM candles, dc WHERE venue='binance' AND symbol='BTCUSDT' AND interval='1h'
  AND open_time > dc.t - interval '2424 hours' AND open_time <= dc.t GROUP BY dc.t" | tr '|' ' ')
have="${have:-0}"
if [ "$have" -ge 2424 ] && [ "$dcbar" = t ]; then pass "complete: $have/2424 bars, latest daily close stored"
elif [ "$dcbar" = t ]; then fail "$((2424 - have)) hourly bar(s) missing in the last 101 days: run 'pnpm history' (H2 may report its signal as unknown)"
else fail "latest daily close not stored yet ($have/2424 bars): wait a few minutes after start, or run 'pnpm history'"; fi

echo
[ "$FAILS" = 0 ] && echo "All checks passed." || echo "$FAILS check(s) failed."
exit $((FAILS > 0))
