# Live execution on Binance Spot

The live layer (`server/src/live/`) turns a strategy's **target allocation** (share of managed equity in BTC) into
real Binance Spot orders. It runs alongside the paper portfolios and changes nothing about them.

**State when this was written (2026-12-07): no live account exists, `LIVE_PRODUCTION_ENABLED` is unset (off), and no
real order has ever been placed.** Neither H2 nor H3 passed its pre-registered holdout (RESEARCH §20). Funding a
live account is your decision, not a research recommendation.

## 1. Separation

| | Paper | Testnet | Production |
|---|---|---|---|
| Where | `engine/` (simulated fills on the live book) | testnet.binance.vision | api.binance.com |
| Keys | none | `BINANCE_TESTNET_KEY_FILE` | `BINANCE_PRODUCTION_KEY_FILE` |
| Runs when | always | the account is `active` | the account is `active` **and** `LIVE_PRODUCTION_ENABLED=true` |
| Simulator (`sim`) | only in `src/verify/live-scenario.ts` | | |

- Strategy and execution are separate. `live/allocation.ts` calls the same frozen `evaluate()` used by the backtest
  and paper bot, on closed hourly candles only, and returns a target share. `live/live-planner.ts` turns the target
  plus real balances, exchange filters and fees into orders. `live/live-engine.ts` sends the orders and reconciles them.
- Each live account runs one strategy (`trend_sma100d@1` = H2, `voltarget_50@1` = H3). Only one non-disabled live
  account per environment is allowed, so two strategies can never trade the same Binance balance.
- Futures stay research-only. The live layer has no futures, margin, borrowing, withdrawal or transfer code.

## 2. What it does every cycle (60 s)

0. **One worker per account.** A cycle holds a Postgres advisory lock for its account. A second worker, in this or any
   other process, gets `BUSY` and does nothing. The lock disappears with its session, so a crashed worker never
   blocks the account.
1. **Reconcile first.** Every order that is not final in Postgres is queried on Binance by its client id.
   - An `INTENT` row that was never sent becomes `NOT_SENT`.
   - An order is final locally only when its booked trades add up to Binance's executed quantity. Trades come from
     the order response and the trade list, merged and deduplicated by trade id. Until then it is `RECONCILING`.
   - An order Binance does not show is declared never accepted (`NOT_ACCEPTED`) only after **10 minutes and 3
     lookups**, and never if Binance has shown it once. A lookup can lag acceptance.
   - While any order is unknown or `RECONCILING`, the cycle stops (`WAITING`): it detects no deposits and **sends
     nothing**. Client ids are never reused.
2. **Read the account**: balances, commission rates and `canTrade`.
3. **Detect deposits.** Any balance change not explained by this bot's own recorded fills is an external flow
   (deposit or withdrawal). It is stored once in `live_cash_flows` with its USDT value and the equity just before it.
   The first reconciliation records the starting balances as the initial contribution.
4. **Target.** The latest closed 00:00 UTC daily close gives the target. If cycles were missed, a "missed interval" note
   records how many daily closes were skipped, and the bot acts on the **current** valid target only. It never replays
   old signals at stale prices.
5. **Plan and send.** Every order, conversions included, goes through one dispatch gate.
   - The gate share-locks the account row and re-reads its state; only then does it mark the order `SUBMITTING` and
     send it.
   - Pause and Disable must update that row, so they wait for an in-flight request. Once Pause returns, nothing more
     is sent until Resume.
   - Orders are LIMIT IOC at the best bid/ask ± `maxSlippageBps`, sized by LOT_SIZE, NOTIONAL and
   PERCENT_PRICE_BY_SIDE, with fees taken into account. Each order is written to Postgres as `INTENT` before it is
   sent. Anything too small is skipped, and the reason is stored and shown.

### When it trades

| Event | H2 (all BTC or all USDT) | H3 (vol-target share) |
|---|---|---|
| Daily close | moves to 0 % or 100 % when the signal changes | rebalances if more than 10 points off target |
| USDT deposit | target 100 %: buys BTC with it. Target 0 %: **keeps it in USDT** | moves the account to the current target of the **updated** equity |
| BTC deposit | target 0 %: sells it to USDT. Target 100 %: keeps it | moves to the target of the updated equity (sells only the excess) |
| USDC deposit | converted directly: USDC→BTC via BTCUSDC for the BTC the target needs, the rest USDC→USDT via USDCUSDT | same |
| Below the minimum | waits, says "more USDT: the X USDT order needed is below the 5 USDT exchange minimum" | same |

- Deposits are **never profit**. The dashboard shows net contributions, trading P&L (equity − contributions) and a
  time-weighted return that chains sub-periods between flows.
- Conversions use the most direct liquid route and never buy and sell the same asset in one cycle. Planned and actual
  conversions are listed separately.
- Every balance is listed with a status and reason:
  - `dust`: below every route's minimum order. It counts in equity and is converted once more arrives.
  - `locked`: in an open order. It counts in equity but is not traded.
  - `unsupported`: no direct route to BTC or USDT. It is not counted in equity and never sold. With `--allowlist`, assets outside the list are shown as
  `unmanaged` and ignored.

## 3. Limits and pause

- Per account (`limits` JSON, set at creation):
  - `maxExposure` (default 1): the maximum BTC share.
  - `dailyLossLimitPct` (default 10): the trading loss today, excluding deposits. Reaching it blocks BTC buys until
    00:00 UTC.
  - `maxSlippageBps` (default 25): the maximum price distance from the touch.
  - `maxOrderUsdt` (default none): a per-order cap.
- **Pause** (CLI, or the dashboard from the server machine only) is stored in Postgres and survives restarts. While
  paused, the bot still reconciles, records deposits and shows what it would do, but sends nothing.
- **Production safety**: the server must run with `LIVE_PRODUCTION_ENABLED=true`, and the account must have been
  activated once with a typed phrase after a passing preflight from the last 24 h. Without the flag the service makes
  no private production call at all.

## 4. Secrets

- Keys are read only on the server, from a JSON file **outside the repository** whose path is given in `.env`. The
  file must be `chmod 600`, or the server refuses it.
  - Ed25519 (recommended): `{"apiKey": "...", "privateKeyFile": "/abs/path/ed25519.pem"}`, with the PEM also chmod 600.
  - HMAC: `{"apiKey": "...", "secretKey": "..."}`.
- Key material is never sent to the browser, written to the database or logs, or included in API responses. The
  dashboard only says "key file loaded (server only)".
- `.gitignore` excludes `*.pem`, `*.key` and `binance-*.json`. Still keep the files outside the repo.

## 5. One-time steps to connect a dedicated Binance account

Testnet first. The steps are identical, with `testnet` in place of `production`.

1. **Dedicated account.** Create a Binance sub-account (or use an account holding nothing else) for this bot only. If
   that is impossible, use `--allowlist BTC,USDT,USDC` so other holdings are ignored.
2. **API key** on that account: Ed25519 preferred.
   - Permissions: **Enable Spot & Margin Trading only**. Reading is implied. **Withdrawals disabled.** No futures or
     margin.
   - Restrict the key to the server's public IP.
3. **Key file** on the server, outside the repo:
   ```sh
   mkdir -p ~/.config/btc-trader && chmod 700 ~/.config/btc-trader
   openssl genpkey -algorithm ed25519 -out ~/.config/btc-trader/ed25519.pem   # register the public key with Binance:
   openssl pkey -in ~/.config/btc-trader/ed25519.pem -pubout
   # write ~/.config/btc-trader/binance-production.json  {"apiKey":"<from Binance>","privateKeyFile":"/home/<you>/.config/btc-trader/ed25519.pem"}
   chmod 600 ~/.config/btc-trader/*
   ```
4. **`.env`**: `BINANCE_PRODUCTION_KEY_FILE=/home/<you>/.config/btc-trader/binance-production.json`. Leave
   `LIVE_PRODUCTION_ENABLED` unset for now.
5. **Create and preflight** (read-only, sends nothing):
   ```sh
   cd server && pnpm build
   node --env-file=../.env dist/live/cli.js public-check --env production
   node --env-file=../.env dist/live/cli.js create --name main --env production --strategy voltarget_50@1 --limits '{"maxOrderUsdt":250}'
   node --env-file=../.env dist/live/cli.js preflight --name main
   ```
   The preflight must show `"ok": true`, `canWithdraw`/`enableWithdrawals` false, and the balances, target, intended
   orders and estimated fees you expect.
6. **Activation (the real-money decision).**
   ```sh
   node --env-file=../.env dist/live/cli.js activate --name main --confirm "ACTIVATE main ON PRODUCTION" --note "<why>"
   # then set LIVE_PRODUCTION_ENABLED=true in .env and restart the server
   ```
   From then on it runs autonomously: deposits, conversions and strategy trades need no per-order approval.
7. **Stop at any time**: `node --env-file=../.env dist/live/cli.js pause --name main --reason "..."` (persistent), or
   remove `LIVE_PRODUCTION_ENABLED`, or `disable`.

## 6. Verification status

| Item | How | Status |
|---|---|---|
| Zero start, sub-minimum deposit, top-up, BTC deposit, USDC conversion, partial fill, ack lost + restart, lost request, pause | `src/verify/live-scenario.ts` (real engine/schema/strategies, simulated Binance, real candles) | passes |
| Planner / filters / signing / targets | `test/live.test.ts` | passes |
| BTCUSDT/BTCUSDC/USDCUSDT filters, time, book on testnet + production | `cli.js public-check` (unauthenticated) | passes |
| Signed calls (account, order, myTrades) on testnet | needs a testnet key file | **not run** |
| `apiRestrictions`, real commission rates, real partial fills/timeouts | needs production key / real orders | **not run** (by design) |

Run the scenario:
```sh
docker compose exec db psql -U trader -c "CREATE DATABASE trader_verify_live"
cd server && DATABASE_URL=postgres://trader:trader@localhost:5434/trader_verify_live node dist/verify/live-scenario.js
```

## 7. Execution-safety fixes (branch `fix/live-exec-high-severity`)

These are the three high-severity audit findings. Each has a test in `server/test/live-exec.test.ts` that fails on the
audited code (`docs/live-fixes/regression-before-fix.txt`) and passes after the fix
(`docs/live-fixes/regression-after-fix.txt`).

| # | Defect | Fix |
|---|---|---|
| 1 | Two workers recorded the same deposit and both bought (79.5 % BTC under a 40 % cap) | per-account advisory lock for the whole cycle; the dispatch gate runs on the lock's own session |
| 2 | Lost ack plus an empty trade list: the order was marked FILLED with no fills, and the trade showed up as a BTC deposit and a USDT withdrawal. After recvWindow + 60 s an invisible order was written off and replaced | `RECONCILING` until booked trades equal the executed quantity; response and trade list merged and deduplicated; write-off needs 10 min, 3 lookups and an order never seen |
| 3 | A worker that read "active" sent an order after Pause committed | dispatch gate: share lock on the account row, state re-read, `SUBMITTING` committed, then send. Pause waits for in-flight requests |

Schema: `009_live_exec_safety.sql` adds `live_orders.exchange_status`, `not_found_count` and `RECONCILING` to the
open-order index. It is additive only.
