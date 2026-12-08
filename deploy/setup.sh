#!/usr/bin/env bash
# One-VM setup for btc-trader (Ubuntu 24.04, arm64 or amd64). Safe to run again: it never replaces .env, never
# changes the database password and never drops or recreates the database. See docs/DEPLOY.md.
#
#   cd ~/btc-trader && ./deploy/setup.sh
#
# Installs PostgreSQL 17 (PGDG, localhost only), Node.js 22 (NodeSource) and pnpm, builds the server and the
# dashboard, and runs exactly one backend as the systemd service "btc-trader" (restart on crash and at boot),
# listening on 127.0.0.1 only. New .env files get LIVE_PRODUCTION_ENABLED=false and no Binance keys.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO_DIR/.env"
SERVICE=btc-trader
PG_MAJOR=17
NODE_MAJOR=22
PNPM_VERSION=10.13.1
RUN_USER="$(id -un)"
SKIP_PACKAGES="${SKIP_PACKAGES:-0}" # 1 = do not touch apt (already installed)

say() { printf '\n== %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[ "$RUN_USER" != root ] || die "run as the normal login user (e.g. ubuntu) with sudo rights, not as root"
[ -f "$REPO_DIR/pnpm-lock.yaml" ] || die "run from a clone of the btc-trader repository"
sudo true || die "this user needs sudo rights"

# ------------------------------------------------------------------------------------------------- packages
if [ "$SKIP_PACKAGES" != 1 ]; then
  say "system packages"
  . /etc/os-release
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ca-certificates curl gnupg openssl python3 iproute2 >/dev/null
  sudo install -d -m 0755 /usr/share/postgresql-common/pgdg /etc/apt/keyrings
  if [ ! -f /etc/apt/sources.list.d/pgdg.list ]; then
    sudo curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" |
      sudo tee /etc/apt/sources.list.d/pgdg.list >/dev/null
  fi
  if [ ! -f /etc/apt/sources.list.d/nodesource.list ]; then
    curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | sudo gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
    echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" |
      sudo tee /etc/apt/sources.list.d/nodesource.list >/dev/null
  fi
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "postgresql-$PG_MAJOR" "postgresql-client-$PG_MAJOR" nodejs >/dev/null
  if [ "$(pnpm --version 2>/dev/null || true)" != "$PNPM_VERSION" ]; then sudo npm install -g --silent "pnpm@$PNPM_VERSION"; fi
fi
command -v node >/dev/null || die "node is not installed"
command -v pnpm >/dev/null || die "pnpm is not installed"

# ------------------------------------------------------------------------------------------------- postgres
say "PostgreSQL $PG_MAJOR (localhost only, data in /var/lib/postgresql/$PG_MAJOR/main)"
sudo systemctl enable --now postgresql >/dev/null 2>&1 || true
sudo pg_conftool "$PG_MAJOR" main set listen_addresses localhost
sudo systemctl restart "postgresql@$PG_MAJOR-main"
PG_PORT="$(sudo pg_conftool -s "$PG_MAJOR" main show port)"
for _ in $(seq 1 30); do sudo -u postgres psql -p "$PG_PORT" -qAtc 'select 1' >/dev/null 2>&1 && break; sleep 1; done

# ------------------------------------------------------------------------------------------------- .env (secrets)
if [ -f "$ENV_FILE" ]; then
  say ".env exists: kept as is ($ENV_FILE)"
else
  say "creating $ENV_FILE (new database password, no Binance keys, LIVE_PRODUCTION_ENABLED=false)"
  PASS="$(openssl rand -hex 24)"
  umask 077
  {
    echo "# Written by deploy/setup.sh on $(date -u +%FT%TZ). Never replaced by later runs."
    echo "# Binance keys: enter them in the dashboard (Live tab → Connect); they are saved in this file."
    sed -e "s|^DATABASE_URL=.*|DATABASE_URL=postgres://trader:${PASS}@127.0.0.1:${PG_PORT}/trader|" \
        -e "s|^PORT=.*|PORT=3000|" "$REPO_DIR/.env.example"
    echo
    echo "# Bind the API and dashboard to localhost only (reach them through an SSH tunnel)."
    echo "HOST=127.0.0.1"
    echo "# Production orders stay off until you change this to true and restart the service."
    echo "LIVE_PRODUCTION_ENABLED=false"
  } >"$ENV_FILE"
  umask 022
fi
chmod 600 "$ENV_FILE"
grep -q '^HOST=' "$ENV_FILE" || { printf '\n# Added by deploy/setup.sh: localhost only.\nHOST=127.0.0.1\n' >>"$ENV_FILE"; echo "added HOST=127.0.0.1 to .env"; }
grep -q '^LIVE_PRODUCTION_ENABLED=' "$ENV_FILE" || { printf '\n# Added by deploy/setup.sh.\nLIVE_PRODUCTION_ENABLED=false\n' >>"$ENV_FILE"; echo "added LIVE_PRODUCTION_ENABLED=false to .env"; }

DATABASE_URL="$(grep -E '^DATABASE_URL=' "$ENV_FILE" | tail -1 | cut -d= -f2-)"
read -r DB_USER DB_PASS DB_HOST DB_PORT DB_NAME < <(python3 - "$DATABASE_URL" <<'PY'
import sys, urllib.parse as u
p = u.urlparse(sys.argv[1])
print(u.unquote(p.username or ''), u.unquote(p.password or ''), p.hostname or '', p.port or 5432, p.path.lstrip('/'))
PY
)
[ "$DB_HOST" = 127.0.0.1 ] || [ "$DB_HOST" = localhost ] || die "DATABASE_URL in .env must point at 127.0.0.1 (found $DB_HOST)"
[ "$DB_PORT" = "$PG_PORT" ] || die "DATABASE_URL port $DB_PORT differs from the PostgreSQL $PG_MAJOR port $PG_PORT"

say "database role and database (created only if missing)"
psql_admin() { sudo -u postgres psql -p "$PG_PORT" -v ON_ERROR_STOP=1 -qAt "$@"; }
if [ "$(psql_admin -c "select 1 from pg_roles where rolname='$DB_USER'")" != 1 ]; then
  psql_admin -v u="$DB_USER" -v p="$DB_PASS" <<<"CREATE ROLE :\"u\" LOGIN PASSWORD :'p';"
  echo "created role $DB_USER"
fi
if [ "$(psql_admin -c "select 1 from pg_database where datname='$DB_NAME'")" != 1 ]; then
  psql_admin -c "CREATE DATABASE \"$DB_NAME\" OWNER \"$DB_USER\""
  echo "created database $DB_NAME"
fi
PGPASSWORD="$DB_PASS" psql -h 127.0.0.1 -p "$PG_PORT" -U "$DB_USER" -d "$DB_NAME" -qAtc 'select 1' >/dev/null ||
  die "cannot log in as $DB_USER with the password in .env; nothing was changed (the role existed before with another password)"

# ------------------------------------------------------------------------------------------------- build
say "install and build (server + dashboard)"
cd "$REPO_DIR"
BUILD_LOG="$(mktemp)"
{ CI=true pnpm install --frozen-lockfile && pnpm build; } >"$BUILD_LOG" 2>&1 || { tail -30 "$BUILD_LOG"; die "install/build failed (full log: $BUILD_LOG)"; }
rm -f "$BUILD_LOG"

# ------------------------------------------------------------------------------------------------- service
say "systemd service $SERVICE (one instance, restart on crash and at boot)"
NODE_BIN="$(command -v node)"
sed -e "s|@USER@|$RUN_USER|g" -e "s|@REPO@|$REPO_DIR|g" -e "s|@NODE@|$NODE_BIN|g" -e "s|@PG@|postgresql@$PG_MAJOR-main.service|g" \
  "$REPO_DIR/deploy/btc-trader.service" | sudo tee /etc/systemd/system/$SERVICE.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE" >/dev/null 2>&1
if [ "${NO_START:-0}" = 1 ]; then
  echo "NO_START=1: service enabled, not (re)started"
else
  sudo systemctl restart "$SERVICE"
  for _ in $(seq 1 90); do curl -fsS "http://127.0.0.1:3000/api/live" >/dev/null 2>&1 && break; sleep 2; done
  systemctl is-active --quiet "$SERVICE" || die "service did not start: journalctl -u $SERVICE -n 50"
fi

say "done"
cat <<EOF
Backend: systemd service '$SERVICE' (journalctl -u $SERVICE -f), listening on 127.0.0.1:3000 only.
Dashboard from your laptop:
  ssh -N -L 3000:127.0.0.1:3000 $RUN_USER@<VM public IP>
  then open http://127.0.0.1:3000
Check everything:  ./deploy/verify.sh
EOF
