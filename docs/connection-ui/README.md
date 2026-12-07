# Binance connection from the dashboard, and live execution of every Spot strategy

Branch `feat/binance-connection-ui`, from `fix/live-exec-blockers` @ `bd1992e`. Everything here ran against the local
simulator, a disposable PostgreSQL, a disposable backend `.env` and synthetic credentials. No Binance endpoint was
contacted: the preview backend runs with `review/connection/offline-preload.cjs`, which refuses every non-loopback
connection.

## Screenshots (headless Chrome driving the real dashboard)

| File | What it shows |
|---|---|
| `01-empty-state.png` | "No Binance account is connected" with the **Connect Binance** button |
| `02-form-ed25519.png` | the form: Spot Testnet default, PRODUCTION labelled separately, Ed25519 write-only key field, the six strategies with research verdicts |
| `03-invalid-credentials.png` | Test connection with an unregistered key: `Binance rejected these credentials (-2015 …)` |
| `04-test-ok.png` | signed read-only check OK, balances seen; nothing saved |
| `05-connected-dashboard.png` | after **Save connection (paused)**: environment, connection, strategy, BTC/USDT balances, last sync, trading state, **Start Testnet trading** |
| `06-after-backend-restart.png` | the same after a backend restart (credentials read back from the backend `.env`) |
| `07-h4a-selected-small-balance.png` | H4-A selected: paused, and waits for "1000 USDT free for a lot … the account has 500.00 USDT free"; lot table |
| `08-process-env-conflict.png` | a `BINANCE_TESTNET_API_KEY` in the server's process environment: conflict shown, saving refused |
| `09-testnet-trading-started.png` | after the separate Start action: the scheduler's first H3 order filled on the simulator |

## Evidence

- `browser-flow.txt`: 34 browser and API checks, 0 failed. They cover empty state, invalid key, successful check,
  double-click save (one account), reload, ten backend restarts, each of the six strategies selected in the browser
  and run by the scheduler after a restart, Ed25519, a zero-balance key, CSRF/Origin/Host refusals, no secret in any
  response or log, refusal while an order is unresolved, the process-environment conflict, and production untouched.
  Zero simulator order submissions until Start.
- `per-strategy.json`: per strategy, what the scheduler planned (paused) after selection, reload and restart.
- `strategies-on-simulator.txt`: `review/connection/strategies.cjs`, the strategy-specific decisions through the live
  engine, 10 cases, 0 failed.
- `other-checks.txt`: the full suite, the blocker regressions, the recovery and upgrade fixtures, and the scenarios.

## Reproduce

```sh
docker run -d --rm --name btc-conn-pg -p 127.0.0.1:5438:5432 -e POSTGRES_USER=rev -e POSTGRES_PASSWORD=rev \
  -e POSTGRES_DB=strategies_test --tmpfs /var/lib/postgresql/data postgres:17
for d in conn_preview_test suite_test; do docker exec btc-conn-pg psql -U rev -d strategies_test -c "create database $d"; done
cd server && pnpm build && (cd ../web && pnpm build)
U=postgres://rev:rev@127.0.0.1:5438

# strategy decisions through the live engine (simulator, synthetic candles)
DATABASE_URL=$U/strategies_test node review/connection/strategies.cjs

# browser flow (needs google-chrome); PREVIEW_DIR must be a scratch directory, never the repository
P=$(mktemp -d)/conn-preview
node review/connection/make-preview-env.cjs $P 3100 8765 $U/conn_preview_test
DATABASE_URL=$U/conn_preview_test node review/connection/seed-candles.cjs
node review/connection/browser-flow.cjs $P ../docs/connection-ui

# unit / integration suite
LIVE_TEST_DATABASE_URL=$U/suite_test pnpm exec vitest run --testTimeout=60000

# a long-running preview to click through yourself (fresh database and files)
docker exec btc-conn-pg psql -U rev -d strategies_test -c "drop database conn_preview_test" -c "create database conn_preview_test"
P=$(mktemp -d)/conn-preview && node review/connection/make-preview-env.cjs $P 3100 8765 $U/conn_preview_test
review/connection/preview.sh $P        # http://127.0.0.1:3100 ; synthetic keys for the simulator: $P/driver-credentials.json
```
