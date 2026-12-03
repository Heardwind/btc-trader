# Research log

Labels used throughout: **[OBSERVED]** live public market data · **[SIMULATED]** paper fills ·
**[BACKTEST]** historical simulation · **[ASSUMPTION]** a modeling choice that has not been validated.

## 1. Objective ("optimal")

Binance BTC/USDT spot, long or flat, no leverage, hourly decisions. A strategy is preferred only if,
**after costs**, it beats both cash and an **exposure-matched** BTC buy-and-hold on validation data, with
acceptable max drawdown, reasonable turnover, and results that hold across half-year sub-periods. Among
strategies that pass, the simplest wins. "No demonstrated edge" is an acceptable outcome; staying in USDT is
a valid decision.

## 2. Data actually used (v1)

| Source | Question it answers | Update | History | Known at decision time? | Cost |
|---|---|---|---|---|---|
| Binance spot 1h klines (`data-api.binance.vision`) | price breakout, volume, taker-buy share | hourly | 2017→ (we load 2022→) | yes — bar is final at close | free |
| Binance spot depth (top 100) | executable fill price, spread | 3 s poll | none (collected prospectively, 1-min samples in `book_snapshots`) | yes | free |
| Coinbase BTC-USD 1h candles | is the breakout broad (other USD venue)? | hourly; may revise for ~seconds after close | 2015→ | decision waits 30 s after close; revisions after that are not seen by the decision (inputs snapshot stored) | free |
| Coinbase USDT-USD 1h candles | convert Binance USDT price to USD for cross-venue comparison | hourly | 2021→ | same as above | free |
| Binance USD-M premium-index 1h klines | are perpetuals unusually expensive? | hourly | 2019→ | yes | free |

Not integrated yet (deliberately): ETF flows, news/events, on-chain, Hyperliquid wallets, options, Fear & Greed.
Each needs point-in-time history that free sources don't reliably provide; they will be collected
prospectively only once a base strategy shows something worth refining.

Point-in-time: every candle row has `first_seen_at`; every decision stores the exact inputs it used
(`decisions.inputs`), so later revisions cannot leak into the past.

## 3. Hypothesis H1 (pre-registered before any result was seen)

> Hourly BTC breakouts follow through better when aggressive spot buying increases and another USD venue
> confirms the move. Expensive perps reduce the advantage.

Rules (code: `server/src/strategy/breakout.ts`, ids frozen in `registry.ts`):

- **Entry:** 1h close > highest high of previous 24 bars.
- **Flow filter:** taker-buy share ≥ 52% and quote volume ≥ 1.0× median of previous 24 bars.
- **Cross-venue filter:** Coinbase BTC-USD close ≥ 0.999 × its own previous-24h high, same hour.
- **Premium filter:** perp premium < its 95th percentile over the previous 720 hours.
- **Exit:** close < lowest low of previous 12 bars, or close ≤ initial stop (entry close − 2.5 × ATR24).
- **Sizing:** 100 % of equity (risk limit `MAX_EXPOSURE`), no leverage.
- **Abandon if:** on validation, H1 does not beat the unfiltered baseline after costs on return/drawdown,
  or neither beats exposure-matched buy-and-hold, or trades are too few to judge.

Complete search space (all run, all logged in `backtest_runs`): baseline, +flow, +Coinbase, H1 (both),
H1+premium. Nothing else was tried.

## 4. Backtest setup

- Periods: **dev** 2022-01-01→2024-07-01, **validation** 2024-07-01→2025-07-01,
  **holdout** 2025-07-01→2026-12-01 *reserved, not run* (`ALLOW_HOLDOUT=1` required).
- **[ASSUMPTION]** Fill = next 1h bar **open** (first price observable after the decision) ± 3 bps
  slippage, plus 10 bps taker fee per side (BTC fee on buys, USDT fee on sells). Exits are evaluated
  only on hourly closes, so intrabar stop/target ordering never has to be guessed.
- Starting capital 10,000 USDT.

## 5. Results — [BACKTEST] run 2026-12-03

| Strategy | Dev net | Dev maxDD | Dev trades | Val net | Val maxDD | Val trades | Val exposure | Exp-matched B&H (dev / val) |
|---|---|---|---|---|---|---|---|---|
| baseline | −45.2 % | 51.0 % | 258 | −0.5 % | 27.9 % | 109 | 40 % | +19.7 % / +27.5 % |
| + flow | −42.4 % | 53.4 % | 219 | +0.4 % | 27.1 % | 102 | 38 % | +16.6 % / +25.9 % |
| + Coinbase | −45.2 % | 51.0 % | 258 | −0.5 % | 27.9 % | 109 | 40 % | +19.7 % / +27.5 % |
| H1 (flow + Coinbase) | −42.4 % | 53.4 % | 219 | +0.4 % | 27.1 % | 102 | 38 % | +16.6 % / +25.9 % |
| H1 + premium | −31.7 % | 50.6 % | 195 | +3.7 % | 22.9 % | 99 | 36 % | +15.0 % / +24.6 % |
| BTC buy & hold | +32.5 % | — | — | +70.3 % | — | — | 100 % | |

Half-year stability (dev+val): baseline lost money in 5 of 7 half-years, including strong bull halves
(2023H2 −12 % while BTC +39 %).

### Verdict: H1 rejected. No demonstrated edge.

1. **No variant beats exposure-matched buy-and-hold** in either period — by 20–60 points in dev and
   ~21–28 points in validation. Hourly breakout timing destroys value here.
2. **Costs dominate.** ~250 round trips in 2.5 years; average trade −0.18 % vs a ~0.26 % round-trip cost.
   Gross edge per trade is roughly zero.
3. **Cross-venue confirmation is uninformative at 1h resolution.** Coinbase confirmed 1,132 of 1,133
   Binance breakouts (within 10 bps); the filter never binds. Venues are arbitraged within seconds,
   so any cross-venue signal must be measured at minute resolution (divergence/lead-lag), not at hourly closes.
4. Flow and premium filters help slightly (fewer bad trades), but the improvement is small relative to
   the gap to the benchmark and is within what a 5-variant search can produce by chance.

The paper portfolios still run forward so the execution path, reporting, and data collection are exercised
on live data, and so forward results can be compared with backtest expectations. They are **not** a
candidate for live trading.

### Suggested next hypotheses (not yet tested; must be pre-registered first)

- Slower trend/regime filter (daily or 4h), which cuts turnover by an order of magnitude. Test vs exposure-matched B&H.
- Volatility-targeted exposure (scale position by inverse realized vol) as a risk overlay on buy-and-hold.
- Minute-level cross-venue divergence (Coinbase premium vs Binance) as a short-horizon signal, using
  prospectively collected book data.

## 6. Forward paper — [OBSERVED] data, [SIMULATED] fills

- Decision ~30 s after each hourly close (waits up to 5 min for inputs, then decides with missing inputs marked unavailable → SKIP, or BLOCKED if Binance itself is missing).
- **[ASSUMPTION]** Fill = walk the live Binance top-100 depth snapshot fetched *after* the decision, +1 bp
  extra adverse slippage, 10 bps taker fee. Latency is measured, not assumed. Queue position, partial fills
  and market impact beyond the snapshot are not modeled (negligible at 10k USDT on BTCUSDT; ~1.8 BTC at top of book).
- Verified 2026-12-03 (`server/src/verify/e2e.ts`, separate DB, live book): buy filled at ask+1 bp, 276 ms
  decision→book latency; round trip cost 21.5 bps; duplicate execution ignored; orphan decision reconciled
  to CANCELLED; ledger = sum of fills.

## 7. Claude-assisted portfolio — not built yet

Planned design: a second paper portfolio that sees the same deterministic signal and may only ACCEPT or SKIP it
(never size or create orders). Record input snapshot, decision, model id, prompt version, latency and API cost
in `decisions`; if the model is late (> 20 s) or unavailable, the default is SKIP (logged). Given that the
underlying signal has no edge, a model gating it cannot be meaningfully evaluated yet; build this once a base
strategy survives validation.

## 8. Live trading

Not enabled. `TRADING_MODE` must be `PAPER`; the server refuses to start otherwise. Promotion requires a
separate execution service, a withdrawal-disabled IP-restricted key, and explicit approval.

## 9. Hypotheses H2 and H3 — pre-registered 2026-12-03 13:50 UTC, before any run

Method: `.claude/skills/backtest-expert` (tradermonty/claude-trading-skills @ 92e5956, installed at project
scope). Applied: one-sentence hypothesis, zero-discretion rules, ≤ 3 round-number parameters, identical costs
to H1, friction stress (2× slippage), parameter-plateau scan reported but **not** used to pick parameters,
half-year stability, and an exposure-matched benchmark. Lesson carried over from H1: turnover was the
killer, so both new strategies trade at most once per UTC day.

Shared mechanics (unchanged from H1): Binance BTCUSDT 1h bars; decisions only at the close of the
23:00 UTC bar (= the daily close); fill at the next hourly open ± 3 bps slippage; 10 bps taker fee per
side; 10,000 USDT; long or flat, no leverage, exposure capped by `MAX_EXPOSURE`. Other hours are
recorded as HOLD / STAY_CASH ("waiting for the daily close"). Warm-up history before 2022-01-01 is
loaded for Binance BTCUSDT only (from 2021-05-01) so every period starts with full indicators.

### H2 — slow trend (`trend_sma100d@1`)

> BTC trends persist for weeks to months (time-series momentum), so holding BTC only while its daily
> close is above the 100-day average captures most of the large up-moves and sits in cash through
> prolonged bear markets, at a small fraction of the hourly breakout's turnover.

- **Daily close** = close of the 23:00 UTC hourly bar. **SMA** = mean of the last 100 daily closes, today included.
- **Entry:** flat and daily close > SMA → buy with 100 % of equity.
- **Exit:** long and daily close < SMA → sell everything. No stop, no target.
- If any of the 100 daily closes is missing, no new entry (SKIP); an open position is held.
- Parameters: 1 (100 days).

### H3 — volatility-targeted exposure (`voltarget_50@1`)

> BTC volatility clusters and its high-volatility regimes coincide with crashes and deleveraging, so
> return per unit of risk is lower when recent volatility is high; scaling exposure inversely to recent
> realized volatility should beat holding the same average BTC fraction constantly, with smaller drawdowns.

- **Realized vol σ** = standard deviation of the last 720 hourly log returns (30 days) × √8760.
- **Target exposure** w = min(`MAX_EXPOSURE`, 0.50 / σ).
- **Rebalance** at the daily close only if |w − current BTC share of equity| ≥ 0.10 (buy or sell the
  difference); otherwise HOLD. Never uses a stop.
- If fewer than 700 of the 720 returns are available, no rebalance (SKIP / HOLD).
- Parameters: 3 (target vol 50 %, window 30 days, band 10 points).

### Pass / abandon criteria (fixed now)

A strategy passes to the holdout only if, after costs, on **both** dev and validation:
1. net return > exposure-matched buy-and-hold (H2, H3), and
2. max drawdown < BTC buy-and-hold max drawdown, and
3. criterion 1 still holds with 2× backtest slippage (6 bps), and
4. the plateau scan (H2: SMA 50/75/100/150/200 days; H3: target vol 30/40/50/60/70 %) does not show
   100 days / 50 % as an isolated peak.

Known limitation stated in advance: a daily strategy makes ~5–30 round trips in 3.5 years, below the
30-trade minimum, so the skill's evaluator will report `NOT_EVALUABLE`. Any pass is therefore weak
evidence; the holdout and forward paper results remain the deciding tests.
