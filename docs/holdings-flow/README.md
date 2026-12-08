# Connect once, see every Spot holding, Start / Stop explicitly

Verified against the local simulator with synthetic credentials, a disposable PostgreSQL and a disposable backend `.env`.
The preview backend cannot open any non-loopback connection (`server/review/connection/offline-preload.cjs`), so no
Binance endpoint was contacted. `LIVE_PRODUCTION_ENABLED=false` throughout.

`browser-flow.txt`: 23 checks, 0 failed (headless Chrome driving the real dashboard). Simulator: 2 order submissions,
both after Start; 0 before Start; 0 after the confirmed Stop over two further scheduler cycles and a refresh.

| Screenshot | What it shows |
|---|---|
| `01-test-read-only-key.png` | Test connection with a read-only key on a zero-BTC/USDT account with other assets: Connection OK, Spot holdings table, "View only" reason |
| `02-read-only-start-unavailable.png` | Saved paused; Start trading unavailable with the exact reason (canTrade=false); holdings visible |
| `03-trading-key-paused.png` | Trading key saved, strategy selected, refreshed, after restarts: still Paused, zero orders |
| `04-start-confirmation.png` | Start confirmation: strategy, capital, limits, may convert ETH, XYZ left as is, orders right now |
| `05-trading.png` | Spot Testnet · Connected · Trading |
| `06-stopped-paused.png` | After Stop: Connected · Paused, holdings unchanged, Start trading needed again |

Reproduce (from `server/`, after `pnpm build` and `cd ../web && pnpm build`):

```sh
docker run -d --rm --name btc-flow-pg -p 127.0.0.1:5438:5432 -e POSTGRES_USER=rev -e POSTGRES_PASSWORD=rev \
  -e POSTGRES_DB=strategies_test --tmpfs /var/lib/postgresql/data postgres:17
docker exec btc-flow-pg psql -U rev -d strategies_test -c "create database flow_preview_test" -c "create database suite_test"
U=postgres://rev:rev@127.0.0.1:5438
P=$(mktemp -d)/flow-preview
node review/connection/make-preview-env.cjs $P 3100 8766 $U/flow_preview_test
DATABASE_URL=$U/flow_preview_test node review/connection/seed-candles.cjs
node review/connection/holdings-flow.cjs $P ../docs/holdings-flow
LIVE_TEST_DATABASE_URL=$U/suite_test pnpm exec vitest run --testTimeout=60000
```

Production-only paths (gate off → Start unavailable with the reason, read-only holdings sync with no order cycle, the
typed phrase, key restrictions) are covered by `server/test/holdings-start-stop.test.ts`, because production requests
cannot be redirected to the simulator.
