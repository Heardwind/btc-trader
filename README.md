# btc-trader

BTC/USDT research and paper-trading system. Live **public** market data (Binance, Coinbase, Binance
USD-M premium index), a simulated account, a hard risk gate, a persisted ledger, and a dashboard.
No exchange credentials are used anywhere. Live trading is not implemented and requires explicit approval.

Research findings and assumptions: [`docs/RESEARCH.md`](docs/RESEARCH.md).

Running it on a server (Oracle Cloud Always Free VM, SSH-tunnelled dashboard, laptop database migration): [`docs/DEPLOY.md`](docs/DEPLOY.md).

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
pnpm backtest robustness       # 2x-slippage stress + pre-registered parameter scans (kept off the dashboard)
pnpm backtest robustness-h4    # H4 stress + sensitivity (H4-B − H4-A per variant)
STRATEGY_FILTER=ladder_ pnpm backtest   # re-run only matching strategies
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

H4 end-to-end scenario (real engine, scripted order book, scratch database; `SERVE_PORT=3001` also serves the dashboard):

```bash
docker compose exec db psql -U trader -c "CREATE DATABASE trader_verify_h4"
cd server && DATABASE_URL=postgres://trader:trader@localhost:5434/trader_verify_h4 node --env-file=../.env dist/verify/ladder-scenario.js
```

## Futures research (BTCUSDT USDⓈ-M perpetual, 90 USDT accounts, PAPER only)

- Rules, costs and assumptions: `docs/RESEARCH.md` §13 (pre-registered), results §14.
- `pnpm history` also fetches perp, mark-price and premium klines plus settled funding from 2021-05.
- `cd server && pnpm futures-backtest` runs the complete pre-registered grid: F1 30-day trend and F2 premium reversal × long/flat and long/short × 1× and 2×, at 20, 50 and 90 USDT starting capital, plus the 6 bps stress runs (all sizes) and sensitivity runs (90 USDT). Dev and validation only.
- The live server runs 24 independent futures paper accounts (8 each at 20, 50 and 90 USDT), decides hourly, applies funding at each settlement and checks isolated liquidation at the mark. On the dashboard, switch to **Futures** at the top and pick 20 / 50 / 90 USDT: every table, chart, benchmark and summary follows that capital.
- End-to-end short check (scratch database):
  ```bash
  docker compose exec db psql -U trader -c "CREATE DATABASE trader_verify_fut"
  cd server && DATABASE_URL=postgres://trader:trader@localhost:5434/trader_verify_fut node --env-file=../.env dist/verify/futures-short-scenario.js
  ```

## Live execution (Binance Spot) — off by default

`server/src/live/` can trade a dedicated Binance Spot account with H2 or H3: deposit detection, USDC/BTC conversion,
crash-safe order reconciliation, a persistent pause, and limits. It is separate from the paper bot. Production needs
`LIVE_PRODUCTION_ENABLED=true` **and** a one-time typed activation; neither is set. See `docs/LIVE.md` for the rules,
the verification and the exact connection steps. The dashboard's "Live (Binance Spot)" tab shows the account state.

## How it works

```
public feeds ─► candles / book (Postgres + memory) ─► strategy.evaluate()  (pure, same code as backtest)
                                                    ─► risk gate (emergency stop, stale book, spread, daily loss, exposure)
                                                    ─► decision row (every hour: BUY/SELL/HOLD/STAY_CASH/SKIP/BLOCKED/MISSED)
                                                    ─► fresh depth snapshot ─► simulated fill ─► order+fill+balance (1 tx)
dashboard ◄── REST API ◄── the same decisions / orders / fills / balances / equity_snapshots tables
```

Strategies (`server/src/strategy/registry.ts`, ids frozen; rules in `docs/RESEARCH.md`):
- `trend_sma100d@1` — H2: long while the UTC daily close is above its 100-day SMA, cash otherwise.
- `voltarget_50@1` — H3: BTC share = min(100 %, 50 % / 30-day realized vol), rebalanced at the daily close when off by ≥ 10 points.
- `ladder_fixed2@1` / `ladder_aging@1` — H4-A / H4-B dip-buying lot ladders: 3 × 1,000 USDT lots at −3/−6/−9 % from the
  72 h high close; each lot sells on its own at a 2 % net target (H4-B: 1 % after 24 h, break-even after 72 h).
  Lots and ladder state are persisted (`lots`, `ladder_state`); one decision can place several orders (`orders.leg`).
- `donchian_ens25@1` — H5 (rejected, §16–17): mean of 9 long-only Donchian trend models (5–360 days, ratcheting midpoint
  stop), each sized min(100 %, 25 % / 90-day vol); vol-driven rebalances only past 20 % drift. Backtest only.
- `lowclose10_1d@1` — H6 (rejected, §16–17): buy the 10-day low daily close, hold one day. Backtest only.

The H1 hourly breakout variants were permanently deleted on 2026-12-07 (migration `006_delete_breakout_variants.sql`).

The dashboard's **BACKTEST — What 90 USDT became** panel shows, per starting balance (90 USDT primary, 10,000 USDT;
`SPOT_BACKTEST_CAPITALS`) and period (dev / validation; holdout reserved), each strategy's ending balance, net P&L in
USDT and %, max drawdown, fees, fills, round trips, orders refused by the exchange minimum (5 USDT notional, 0.00001 BTC
step) and its research verdict, against buy-and-hold, cash and an exposure-matched benchmark of the same capital.

Strategy research uses the `backtest-expert` skill installed at project scope in `.claude/skills/`
(from tradermonty/claude-trading-skills @ 92e5956, MIT). Its evaluator:
`python3 .claude/skills/backtest-expert/scripts/evaluate_backtest.py --help` (stdlib only).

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
| `STARTING_CAPITAL_USDT` | 10000 | default per paper portfolio (a portfolio may set its own) |
| `SPOT_BACKTEST_CAPITALS` | 90,10000 | spot backtest starting balances; the first is the primary one |
| `FEE_BPS` | 10 | taker fee per side |
| `EXTRA_SLIPPAGE_BPS` | 1 | adverse slippage on top of walking the live book |
| `BACKTEST_SLIPPAGE_BPS` | 3 | next-open slippage in backtests |
| `MAX_EXPOSURE` | 1.0 | max BTC fraction of equity |
| `MAX_SPREAD_BPS` | 5 | block entries above this spread |
| `MAX_BOOK_AGE_MS` | 15000 | block orders if the book is older |
| `DAILY_LOSS_LIMIT_PCT` | 5 | block new entries for the UTC day |
| `EMERGENCY_STOP` | false | block all orders (decisions still logged) |
| `LIVE_PRODUCTION_ENABLED` | unset (off) | second gate for real production orders (docs/LIVE.md) |
| `BINANCE_TESTNET_KEY_FILE` / `BINANCE_PRODUCTION_KEY_FILE` | unset | path to a chmod-600 key file outside the repo |
| `LIVE_CYCLE_MS` / `LIVE_RECV_WINDOW_MS` | 60000 / 5000 | live cycle interval and Binance recvWindow |
