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

## 10. Results H2 / H3 — [BACKTEST] run 2026-12-03 (after §9 was committed in `4c37c7f`)

Same data, fill rule and costs for every strategy (10 bps fee/side, 3 bps slippage, next-hour open,
10,000 USDT). All five breakout variants were re-run in the same pass so the table compares like with
like; their numbers moved by ≤ 1.1 points vs §5 because every run now starts at exactly 10,000 USDT at
the period start and the first day of 2022 is no longer consumed as warm-up.

**What 10,000 USDT became** (ending balance marked to market; fills = executed orders; round trips = flat → flat)

| Period | Strategy | Ending | Net P&L | Net % | Max DD | Fees | Fills | Round trips | Avg exp. | Exp-matched B&H (DD) |
|---|---|---|---|---|---|---|---|---|---|---|
| dev | H2 trend 100d | 18,551.98 | +8,551.98 | +85.5 % | 30.5 % | 337.36 | 28 | 14 | 51 % | +27.2 % (41.2 %) |
| dev | H3 vol target | 13,673.12 | +3,673.12 | +36.7 % | 64.1 % | 31.84 | 30 | 0 | 89 % | +34.9 % (62.8 %) |
| dev | breakout baseline | 5,365.28 | −4,634.72 | −46.3 % | 51.0 % | 3,533.47 | 519 | 259 | 33 % | +19.7 % (29.0 %) |
| dev | BTC buy & hold | 13,454.18 | +3,454.18 | +34.5 % | 67.4 % | 0 | — | — | 100 % | |
| val | H2 trend 100d | 14,058.02 | +4,058.02 | +40.6 % | 18.1 % | 201.57 | 19 | 9 | 64 % | +44.8 % (20.4 %) |
| val | H3 vol target | 16,947.39 | +6,947.39 | +69.5 % | 29.4 % | 29.70 | 13 | 0 | 94 % | +66.2 % (29.3 %) |
| val | breakout baseline | 9,945.90 | −54.10 | −0.5 % | 27.9 % | 2,270.09 | 218 | 109 | 40 % | +27.5 % (13.0 %) |
| val | BTC buy & hold | 17,025.76 | +7,025.76 | +70.3 % | 30.9 % | 0 | — | — | 100 % | |

**Robustness** (stored with `kind = 'stress' | 'sensitivity'`; `pnpm backtest robustness`)

| | dev net / exp-matched | val net / exp-matched |
|---|---|---|
| H2 at 6 bps slippage | +84.0 % / +27.2 % ✓ | +39.8 % / +44.8 % ✗ |
| H2 SMA 50 / 75 / **100** / 150 / 200 d | +62.5 / +46.5 / **+85.5** / +153.5 / +187.9 % — all ✓ | +42.8 / +45.5 / **+40.6** / +33.2 / +7.7 % — ✓ ✓ ✗ ✗ ✗ |
| H3 at 6 bps slippage | +36.6 % / +34.9 % ✓ | +69.3 % / +66.2 % ✓ |
| H3 target 30 / 40 / **50** / 60 / 70 % | +55.8 / +54.7 / **+36.7** / +26.8 / +27.9 % — ✓ ✓ ✓ ✗ ✗ | +51.5 / +69.6 / **+69.5** / +71.1 / +70.1 % — all ✓ (70 % ties) |

Half-year net (dev → val): H2 −9.4, −12.8, +40.7, +28.6, +23.4, +27.1, +9.3 %; H3 −52.4, −18.7, +76.6, +38.1,
+41.9, +45.2, +13.1 %; BTC −57.3, −18.5, +84.3, +38.8, +47.8, +48.7, +13.5 %.

**backtest-expert evaluator** (dev + val combined, years rounded down to 3; reports in `docs/evaluations/`):
H2 `NOT_EVALUABLE` (23 round trips < 30; 3 years < 5; score 57, profit factor 2.98) ·
H3 `NOT_EVALUABLE` (0 round trips; max DD 64 % ≥ the skill's 50 % hard ceiling; score 25) ·
breakout baseline `REJECT` (negative expectancy, DD 51 %).

### Verdicts against the §9 criteria

**H2 — does not pass to the holdout.** Fails criterion 1 on validation (+40.6 % vs +44.8 % exposure-matched;
also at 2× slippage). Passes criterion 2 decisively (DD 30.5 % / 18.1 % vs 67.4 % / 30.9 % buy-and-hold) and
had lower drawdown than exposure-matched holding in both periods — the trend filter did its job of
sitting out 2022 (−9 %/−13 % vs −57 %/−19 % for BTC). Criterion 4 shows instability: slower SMAs are much
better in dev and much worse in validation — the classic regime-dependence pattern. Reading: a real
drawdown-control tool, not demonstrated return-timing skill; 23 trades cannot separate the two.

**H3 — passes the four §9 criteria, but the evidence is weak and the hypothesis' second half failed.**
Beats exposure-matched holding by only +1.8 / +3.3 points in dev / val (holds at 2× slippage; lower vol
targets beat it by more, so 50 % is not a peak). But at a 50 % target it holds 89–94 % BTC on average
— it is close to buy-and-hold — and its drawdowns equal exposure-matched holding (64.1 vs 62.8 %, 29.4 vs
29.3 %): volatility scaling did **not** reduce drawdowns here. Under the skill's absolute 50 % drawdown
ceiling it is rejected. Per protocol it is *eligible* for the reserved holdout; running the holdout is a
separate decision for the owner (`ALLOW_HOLDOUT=1`), not taken here.

Both strategies run forward as PAPER portfolios with status `testing` (no credentials, no live orders).

## 11. Hypothesis H4 — dip-buying lot ladder — pre-registered 2026-12-03 14:10 UTC, before any code or run

Method: `backtest-expert` skill (hypothesis → zero-discretion rules → identical costs → friction stress →
target sensitivity at 80–120 % → evaluator). Special risk named in advance: a ladder with no stop shows a
high win rate on *closed* lots while losses accumulate in *unsold* lots, so realized and unrealized P&L
are always reported separately and open lots are always in equity at market value.

> After BTC falls 3–9 % from its recent high it usually rebounds by a few percent within days, so small
> lots bought on the way down can each be sold at a modest net profit; lowering the target of older lots
> (H4-B) releases capital stuck in lots that will not reach 2 %, letting the ladder recycle it into new
> dips and improving total return after costs.

### Rules (identical for H4-A and H4-B except the exit target)

- **Data and cadence:** Binance BTCUSDT 1h bars, evaluated at every hourly close (same engine, same
  decision delay). Decisions use only the closed bar; **fills are at the next hourly open** ± 3 bps
  slippage, 10 bps taker fee per side (BTC fee on buys, USDT fee on sells) — the existing cost model.
- **Event order (no intrabar assumptions):** bar highs/lows are never used to trigger or price a fill, so
  a candle that touches both a buy level and a target cannot produce a buy-and-sell inside it. A lot
  filled at the open of bar *t* can first be sold on the close of bar *t* (fill at the open of *t+1*).
  Within one decision, exits are evaluated before entries; a level whose lot exits in this decision
  cannot be re-bought in the same decision. Finer (1-minute) data is not used: it is not stored, and the
  live engine also acts only on hourly closes, so backtest and paper use the same rule. This misses
  intrabar wicks (fewer, later fills in both directions) — a conservative simplification.
- **Reference price R:** while no lot is open, R = highest hourly close of the last 72 hours (current
  close included), re-computed every hour. When the first lot opens, R freezes. R resets (to the
  trailing 72h high) only when every lot is closed.
- **Levels:** L1 = 0.97 R, L2 = 0.94 R, L3 = 0.91 R. One lot per level at most.
- **Entry:** at a close, every level that is *armed*, has no open lot, and has close ≤ level buys one
  lot of 1,000 USDT (gross quote; quantity floored to the 0.00001 BTC step). Several levels can fire on
  one close after a crash. Skipped if USDT < 1,000 or the lot would push BTC exposure above
  `MAX_EXPOSURE`.
- **Arming (no repeat buys while price sits below a level):** levels are armed when R is (re)set. A
  level disarms when its lot is bought, and re-arms only after that lot is sold **and** an hourly close
  is above the level. A price sitting under a level for hours therefore buys it once.
- **Exit (per lot, independent):** sell the whole lot at a close where its expected net profit —
  `qty_net × close × (1 − slippage) × (1 − fee) − cost` — reaches its target × cost. Exiting one lot
  never touches another. No stop loss, no time stop.
  - **H4-A (`ladder_fixed2@1`):** target 2 % net, always.
  - **H4-B (`ladder_aging@1`):** 2 % while the lot is < 24 h old, 1 % from 24 h, 0 % (break-even after
    both fees and the expected exit slippage) from 72 h.
- **Accounting:** each lot stores entry fill price, quantity, fees, entry time, and on exit its own
  exit price, fees, proceeds and realized P&L. Equity = USDT + all BTC × close (open lots at market,
  including the last bar). Unrealized P&L = open lots' market value − their cost. Step-size dust left
  after a sale stays in equity and is reported separately.
- Parameters: 5 (lot size, spacing 3 %, 3 levels, 72 h reference window, target 2 %) + H4-B's two age
  thresholds and two lower targets. All are the round numbers suggested in the request; none were tuned.

### Benchmarks and what is compared

- **Cash** (0 %). **Exposure-matched BTC:** constant BTC fraction equal to the variant's average
  exposure, rebalanced hourly — *no fees or slippage* (favours the benchmark slightly). **BTC
  buy-and-hold** on the full 10,000 (no costs) shown for context. These cost differences are disclosed
  on the dashboard.
- Capital release is measured by average and median holding time of closed lots, lot-hours (capital ×
  time) per closed lot, closed/open lot counts, oldest open lot age and peak capital deployed.

### Questions and criteria (fixed now)

1. *Dip buying vs benchmarks:* a variant "beats" them if its net return after costs is > 0 (cash) and >
   exposure-matched BTC in **both** dev and validation.
2. *Capital release:* H4-B releases capital sooner if its closed lots' average holding time is lower
   than H4-A's in both periods.
3. *Return effect:* H4-B − H4-A net return in USDT and percentage points per period, also at 2×
   slippage. The effect is "robust" only if its sign is the same in both periods and under the
   sensitivity runs: target 1.6 % and 2.4 % (80 / 120 %), spacing 2/4/6 % and 4/8/12 %, and for H4-B age
   thresholds 12/36 h and 48/144 h. Sensitivity runs are reported, never used to pick parameters.
