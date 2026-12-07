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
   other process, gets `BUSY` and does nothing. All cycle writes use the session that holds the lock. A worker
   that loses that connection cannot write through another pooled connection.
1. **Reconcile first.** Every order that is not final in Postgres is queried on Binance by its client id.
   - An `INTENT` row that was never sent becomes `NOT_SENT`.
   - An order is final locally only when its booked trades add up to Binance's executed quantity. Trades come from
     the order response and the trade list, merged and deduplicated by trade id. Until then it is `RECONCILING`.
   - A negative lookup leaves the order unresolved regardless of elapsed time. It is released only on exchange
     evidence: Binance shows it, or the worker that made the one dispatch call recorded that Binance rejected it or
     that the request never left the process (and exchange time is past its signed deadline). See §7.
   - Orders released without being seen on Binance stay under watch: they are looked up every cycle, and a late
     fill is booked once under the original client id.
   - While any order is unknown or `RECONCILING`, the cycle stops (`WAITING`): it detects no deposits and **sends
     nothing**. Client ids are never reused.
2. **Read the account**: balances, commission rates and `canTrade`. The snapshot is used only if it cannot predate
   fills already booked: its `updateTime` must not be older than the newest booked fill or a snapshot already used,
   and its balances must not sit exactly at their pre-fill level. Without `updateTime`, a snapshot that differs
   from the ledger after unconfirmed fills is ambiguous. In each case the cycle waits (`WAITING`, with the reason),
   records no cash flow and sends nothing.
3. **Detect deposits.** Any balance change not explained by this bot's own recorded fills is an external flow
   (deposit or withdrawal). It is stored once in `live_cash_flows` with its USDT value and the equity just before it.
   The first reconciliation records the starting balances as the initial contribution.
4. **Target.** The latest closed 00:00 UTC daily close gives the target. If cycles were missed, a "missed interval" note
   records how many daily closes were skipped, and the bot acts on the **current** valid target only. It never replays
   old signals at stale prices.
5. **Plan and send.** Every order, conversions included, goes through one dispatch gate.
   - The gate locks the account row, checks its state, and commits a dispatch grant before sending once.
     The grant survives the worker's database session. If it is still outstanding, Pause or Disable reports
     `pause pending` or `disable pending`. The request can still dispatch while that state is displayed.
   - A grant clears when its worker has returned from the exchange call and recorded the result, when reconciliation
     obtains positive order evidence, or through verified operator resolution. A completed Pause blocks new
     dispatch. A previously dispatched order may still fill or become visible after Pause.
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
  paused, the bot still reconciles and records deposits after outstanding orders are resolved. Disable blocks
  new grants and keeps outstanding orders on the reconciliation schedule. Accounts using the same environment
  wait for unresolved orders on an earlier account before processing its shared exchange balance.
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

## 7. Unknown orders and upgrade review

An accepted order can be invisible to a lookup for a while. An unknown outcome blocks new orders and balance-based
cash flows across worker restarts, Pause and Disable. Known final orders stay in reconciliation until the booked
trade quantities match the executed quantity.

**Evidence, not statements.** Each order is signed with a timestamp fixed when dispatch is granted and with the
configured recvWindow; both are stored. Binance rejects a delivery after `timestamp + recvWindow`, so after that
exchange time a worker that still holds the request can no longer get it accepted. The worker that makes the one
dispatch call records what it returned (`send_outcome`), even if it has lost its cycle session. The scheduler
releases an order Binance does not show only when:

- Binance answered that dispatch with a rejection (`REJECTED`), or
- the request provably never left the process (connection not established, or the worker lost its session before
  sending) and exchange time is past the signed deadline (`NOT_SENT`, still watched).

A request that timed out after it was sent cannot be shown to be unaccepted: an accepted order may still appear.
The account stays blocked and shows why. `resolve-no-order` is read-only. It prints the order's grant, signed
deadline, recorded dispatch result, lookups and the scheduler's verdict, and what evidence would release it:

```sh
node dist/live/cli.js resolve-no-order --name ACCOUNT --order CLIENT_ID
```

Operator text (`--confirm`, `--evidence`) is not accepted as evidence. Without exchange evidence, keep the account
paused or disabled, keep the sending worker stopped (or let it finish so it can record its result), and do not
trade the account by hand.

Migration 011 puts orders released by the former attestation command (`NOT_ACCEPTED`) under watch. While such an
order is unseen, a change in its base asset waits instead of being recorded as a deposit or withdrawal.

Before applying migration 010, stop workers running the earlier implementation. A mixed-version rollout can
bypass the dispatch grant. The migration marks previous timeout write-offs and final orders with incomplete
fill totals as `REVIEW_REQUIRED`. Review exchange history, the recorded fills, contributions and the ledger
before releasing that account. The migration preserves the historical books and leaves corrections to a separate
operator review.

## 8. What the simulator verifies and what needs Spot Testnet

The simulator (`server/review/blockers.cjs`, `server/test/fixtures/live-recovery.cjs`, `server/test/live-exec.test.ts`)
covers stale and ambiguous account snapshots, worker restarts, partitions and session loss around dispatch, late
visibility of accepted orders, and the recovery paths above. These assumptions about Binance still need a separately
authorized Spot Testnet session:

- `GET /api/v3/account` reports `updateTime`, and it is never older than the balances in the same response. A
  snapshot with a current `updateTime` and lagging balances is caught only when every asset our unconfirmed fills
  touched sits exactly at its pre-fill level. If such a snapshot already contains a new deposit, it is not caught.
- Trade times (`time`, `transactTime`) and `updateTime` share Binance's clock.
- Late deliveries are rejected with -1021 after `timestamp + recvWindow` for `POST /api/v3/order`.
- The REST client's "never sent" classes (ECONNREFUSED, ENOTFOUND, EAI_AGAIN, EHOSTUNREACH, ENETUNREACH) occur only
  before any request byte is written.
- Without `updateTime`, a genuine deposit or withdrawal while fills are unconfirmed keeps the account waiting until a
  snapshot reports `updateTime` or matches the ledger.
