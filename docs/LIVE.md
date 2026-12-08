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
| Keys | none | `BINANCE_TESTNET_*` in the backend `.env` (or legacy `BINANCE_TESTNET_KEY_FILE`) | `BINANCE_PRODUCTION_*` (or legacy `BINANCE_PRODUCTION_KEY_FILE`) |
| Runs when | always | the account is `active` | the account is `active` **and** `LIVE_PRODUCTION_ENABLED=true` |
| Simulator (`sim`) | only in `src/verify/live-scenario.ts` | | |

- Strategy and execution are separate. `live/allocation.ts` calls the same frozen `evaluate()` used by the backtest
  and paper bot, on closed hourly candles only, and returns a target share. `live/live-planner.ts` turns the target
  plus real balances, exchange filters and fees into orders. `live/live-engine.ts` sends the orders and reconciles them.
- Each live account runs one strategy, any registered BTC/USDT Spot strategy (`strategy/registry.ts` is the only list:
  H2 `trend_sma100d@1`, H3 `voltarget_50@1`, H5 `donchian_ens25@1`, H6 `lowclose10_1d@1`, H4-A `ladder_fixed2@1`,
  H4-B `ladder_aging@1`). The dashboard shows each one's research verdict; a Rejected verdict is information, not a
  lock. Only one non-disabled live account per environment is allowed, so two strategies can never trade the same
  Binance balance. Selecting or changing a strategy leaves the account paused.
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

- Credentials live in the **backend `.env`**, the file the server starts with (`--env-file=../.env`, the repository
  root; `LIVE_ENV_FILE` names another file). One set per environment, stored as values:
  `BINANCE_TESTNET_API_KEY` + `BINANCE_TESTNET_API_SECRET` (HMAC) or `BINANCE_TESTNET_API_KEY` +
  `BINANCE_TESTNET_PRIVATE_KEY` (Ed25519, PEM written on one line with `\n` escapes), and the same with
  `BINANCE_PRODUCTION_`. The dashboard writes them (§5); editing the file by hand works too.
- Saving rewrites only that environment's lines: other variables, comments and the other environment's keys are kept
  verbatim. Writes are serialised (in process and with a lock file), verified by re-parsing with Node's own `.env`
  parser, and atomic (temporary file, mode 600, fsync, rename). `.env` is in `.gitignore`.
- One credential source: the scheduler, the CLI and every connection check use `live/credential-store.ts`. A variable
  set in the server's **process environment** with a different value overrides the file (as with `--env-file`). The
  dashboard reports that as a conflict and refuses to save, because the scheduler would ignore the saved value.
- Legacy key files (`BINANCE_*_KEY_FILE`, JSON outside the repo, chmod 600) keep working. While one is set, it is
  used and browser saving for that environment is refused.
- Key material is never sent to the browser, written to the database or logs, or included in API responses. The
  dashboard shows presence, type and source only, and secret fields are never prefilled.
- Credential management is a loopback-only operator interface. The connection must be to and from 127.0.0.1, not
  proxied, with a loopback `Host`, a same-origin `Origin` and the per-process CSRF token. Replacing credentials is
  refused while an order in that environment still needs reconciliation.

## 5. One-time steps to connect a dedicated Binance account

**From the dashboard (no files, paths or CLI needed):** open the dashboard on the server as `http://127.0.0.1:3000`
(or the Vite dev server, `http://localhost:5173`), go to **Live (Binance Spot) → Connect Binance**, choose the
environment and HMAC or Ed25519, enter the key, then **Test connection**. Then choose a label and a strategy and click
**Save connection (paused)**.

- **Connecting is passive.** Test connection, Save, opening the dashboard, Refresh balances and selecting a strategy send
  no order and convert nothing. A new connection starts **paused** and stays paused across reloads and restarts.
- **A connection is a successful signed `GET /api/v3/account`.** Binance reports permission groups such as
  `TRD_GRP_072`, not `SPOT`, and a zero BTC/USDT balance is fine. A **read-only key connects and saves**: it shows the
  holdings and explains why it cannot trade. The only key property that blocks saving is the ability to withdraw.
- **Spot holdings** on the card: every nonzero balance of the Spot wallet (free, locked, total, exactly as Binance
  reports them), plus BTC and USDT even at zero; the last successful sync, whether the data is stale, and **Refresh
  balances**. Syncs are read-only (`GET /api/v3/account`; on production also the key's `apiRestrictions`). They run on
  Save, on Refresh, at every scheduler tick (also while paused and after a restart) and on **production also while
  `LIVE_PRODUCTION_ENABLED` is off**. With the gate off, no production order cycle runs at all. Funding, Earn, Margin and
  Futures wallets are not included.
- The card shows connection and trading separately, e.g. **Production · Connected · Paused**.
- **Start trading** is the one action that lets the scheduler send orders, on testnet and production. It re-checks on
  the server at the moment of the click: account state, no unresolved dispatch, usable credentials, what Binance says
  the key may do (`canTrade`; on production "Enable Spot & Margin Trading" and no withdrawals), and for production
  `LIVE_PRODUCTION_ENABLED=true`. If anything is missing it says exactly what, and the holdings stay visible. Otherwise it
  shows a confirmation: the strategy, the capital managed and the limits (max BTC share, daily loss limit, slippage,
  per-order cap, lot size), **which existing assets it may convert** and which it leaves as they are, and the orders it
  would place right now. The first production start also needs the typed phrase `ACTIVATE <label> ON PRODUCTION`.
  With the default scope (the whole account), a position strategy converts every other asset with a market into
  BTC/USDT; to keep other assets untouched use a dedicated sub-account or an `--allowlist` account (CLI).
- **Stop trading** pauses the strategy (persistent). It sells and converts nothing; the account stays connected and the
  scheduler keeps reconciling earlier orders and fills. It shows **Pause pending** while an order dispatch granted before
  the stop may still reach Binance, and **Paused** once no new order can be dispatched. Starting again needs another
  click on Start trading (the dashboard's old Resume no longer starts a Binance account).

The CLI path below remains supported. Testnet first. The steps are identical, with `testnet` in place of `production`.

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

## 5b. H4 lot ladders on a live account

H4-A/H4-B decide at every hourly close with the strategy's own `evaluate()`/`settle()` (`live/live-ladder.ts`):
- lots of `lotUsdt` (1,000 USDT, never scaled to the balance) at −3/−6/−9 % from the 72 h high close;
- each lot sells on its own when its net target is reached (H4-A 2 %; H4-B 2 %, then 1 % after 24 h, then break-even
  after 72 h);
- lots are rebuilt from their orders' booked fills (qty net of a BTC fee, gross USDT cost), so a late fill counts once;
- the decision state (R, armed levels) settles only after the decision's orders are final;
- one decision per hourly bar; a missed bar is not replayed.

With less than one lot of free USDT, the account waits and says how much is needed. Ladders trade BTCUSDT only:
other assets, and BTC that is not part of a lot, are left as they are. Changing away from a ladder releases its open
lots (status `RELEASED`): their BTC stays and the new strategy manages it.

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
