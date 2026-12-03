# btc-trader

BTC/USDT research and paper-trading system. Live **public** market data (Binance, Coinbase, Binance
USD-M premium index), a simulated account, a hard risk gate, a persisted ledger, and a dashboard.
No exchange credentials are used anywhere. Live trading is not implemented and requires explicit approval.

Research findings and assumptions: [`docs/RESEARCH.md`](docs/RESEARCH.md).

## Stack

- `server/`: NestJS 12 + TypeScript, PostgreSQL via `pg` (plain SQL migrations), native `fetch`.
- `web/`: React 19 + Vite, `lightweight-charts` for candles and equity curves.
- `docker-compose.yml`: Postgres 17 on port **5434**.

## Run

```bash
cp .env.example .env          # paper settings, cost model and risk limits
pnpm install
pnpm db:up                     # postgres in docker
pnpm history                   # hourly history since 2022 (≈5 min, resumable)
pnpm backtest                  # dev + validation backtests -> backtest_runs (holdout reserved)
pnpm --filter web build        # dashboard, served by the API server
pnpm dev:server                # http://localhost:3000
# or during UI work: pnpm dev:web  -> http://localhost:5173 (proxies /api)
pnpm test                      # unit tests (fill model, strategy, backtest timing)
```

End-to-end order-path check against the live book, in a scratch database:

```bash
docker compose exec db psql -U trader -c "CREATE DATABASE trader_verify"
cd server && DATABASE_URL=postgres://trader:trader@localhost:5434/trader_verify node dist/verify/e2e.js
```

## How it works

```
public feeds ─► candles / book (Postgres + memory) ─► strategy.evaluate()  (pure, same code as backtest)
                                                    ─► risk gate (emergency stop, stale book, spread, daily loss, exposure)
                                                    ─► decision row (every hour: BUY/SELL/HOLD/STAY_CASH/SKIP/BLOCKED/MISSED)
                                                    ─► fresh depth snapshot ─► simulated fill ─► order+fill+balance (1 tx)
dashboard ◄── REST API ◄── the same decisions / orders / fills / balances / equity_snapshots tables
```

Guarantees:
- One decision per portfolio per bar (`UNIQUE(portfolio_id, bar_open_time)`), one order per decision
  (`client_order_id = paper-<portfolio>-<decision>`): replays and restarts never duplicate a trade.
- A crash between decision and fill leaves an orphan that is marked `CANCELLED` on boot, never filled late.
- On boot the ledger is checked: balances must equal starting capital plus the sum of fills.
- Bars that closed while the engine was down are recorded as `MISSED`; no trade is simulated after the fact.
- Equity is never marked to a stale price; stale feeds are shown on the dashboard and block orders.
- Strategy ids are immutable: changing parameters without bumping the version stops the server.

## Configuration (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `STARTING_CAPITAL_USDT` | 10000 | per paper portfolio |
| `FEE_BPS` | 10 | taker fee per side |
| `EXTRA_SLIPPAGE_BPS` | 1 | adverse slippage on top of walking the live book |
| `BACKTEST_SLIPPAGE_BPS` | 3 | next-open slippage in backtests |
| `MAX_EXPOSURE` | 1.0 | max BTC fraction of equity |
| `MAX_SPREAD_BPS` | 5 | block entries above this spread |
| `MAX_BOOK_AGE_MS` | 15000 | block orders if the book is older |
| `DAILY_LOSS_LIMIT_PCT` | 5 | block new entries for the UTC day |
| `EMERGENCY_STOP` | false | block all orders (decisions still logged) |
