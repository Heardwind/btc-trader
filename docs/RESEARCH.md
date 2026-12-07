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

## 12. Results H4 — [BACKTEST] run 2026-12-03 (after §11 was committed in `aae57b7`)

Hourly closes, fills at the next open ± 3 bps, 10 bps taker fee per side, 10,000 USDT, identical for both
variants. Ending equity = 10,000 + realized + unrealized + dust (verified to the cent in every run).

| Period | Variant | Ending | Net P&L | Realized | Unrealized | Dust | Max DD | Fees | Closed / open lots | Avg (median) hold, closed | Oldest open | Peak / avg deployed | Exp-matched BTC |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| dev | H4-A | 10,726.14 | +726.14 (+7.3 %) | +977.37 | −265.34 | +14.11 | 19.3 % | 80.00 | 38 / 3 | 63.2 d (2.1 d) | 108.3 d | 3,000 / 2,797 | +12.4 % @ 20 % |
| dev | H4-B | 10,969.27 | +969.27 (+9.7 %) | +1,066.37 | −125.78 | +28.67 | 19.0 % | 160.11 | 78 / 3 | 29.8 d (47 h) | 18.2 d | 3,000 / 2,585 | +11.5 % @ 18 % |
| val | H4-A | 11,232.55 | +1,232.55 (+12.3 %) | +1,221.00 | −12.96 | +24.51 | 7.0 % | 100.23 | 49 / 1 | 15.0 d (3.0 d) | 38.5 d | 2,999 / 2,123 | +12.8 % @ 19 % |
| val | H4-B | 11,255.85 | +1,255.85 (+12.6 %) | +1,204.41 | 0.00 | +51.43 | 6.8 % | 173.22 | 86 / 0 | 7.0 d (36 h) | — | 3,000 / 1,644 | +10.1 % @ 15 % |
| dev / val | BTC buy & hold (full 10,000, no costs) | 13,454 / 17,026 | +34.5 % / +70.3 % | | | | 67.4 % / 30.9 % | 0 | | | | | |

H4-B exits by target: dev 23 at 2 %, 23 at 1 %, 32 at break-even; val 29 / 29 / 28. Dust = sub-0.00001 BTC
remainders after each sale (Binance step size); real BTC, kept in equity, reported separately.

**H4-B − H4-A** (USDT, 3 bps → 6 bps slippage → sensitivity runs; stored as `stress` / `sensitivity`):

| | dev | validation |
|---|---|---|
| Pre-registered | **+243.13** | **+23.30** |
| 2× slippage | +130.69 | −0.05 |
| target 1.6 % / 2.4 % | +7.37 / +158.86 | +66.81 / +45.84 |
| spacing 2 % / 4 % | +250.19 / −105.40 | −33.60 / −271.28 |
| aging 12 h/36 h, 48 h/144 h | +203.22 / +212.54 | −138.47 / −40.57 |
| H4-B avg hold < H4-A? | yes in all 7 rows | yes in all 7 rows |

**backtest-expert evaluator** (dev+val combined, closed lots as trades; `docs/evaluations/h4*`): both
`VALIDATION_REQUIRED` (only 3.5 years < 5), score 75 (A) / 74 (B; flags 9 parameters). Caveat the evaluator
cannot see: on the combined run H4-A's closed lots won **100 %** (79/79, profit factor "no losses") and
H4-B's 95.6 %, because no lot is ever sold at a loss except at break-even — the losses sit in unsold lots
(max drawdown 19 %, unrealized −265 USDT at the end of dev for H4-A). The closed-lot win rate is not
evidence of edge.

### Answers to the §11 questions

1. **Did buying dips beat the benchmarks? Cash yes, BTC no.** Both variants made money in both periods
   (+7–13 %), so they beat cash. Neither beat holding the same average BTC share (15–20 %) in both
   periods: H4-A trailed it by 5.2 and 0.5 points, H4-B trailed by 1.8 in dev and led by 2.5 in validation.
   The benchmark pays no fees (H4 paid 0.8–1.7 % of capital), but H4-A still trails before costs. Against
   buy-and-hold of the whole account (+34.5 % / +70.3 %) the ladder is far behind: it keeps ~80 % in cash.
2. **Did lowering older lots' targets release capital sooner? Yes, clearly and robustly.** Average holding
   time of closed lots fell by about half (dev 63 → 30 days, validation 15 → 7 days), H4-B completed twice as
   many lot cycles (78 vs 38, 86 vs 49), its oldest stuck lot at the end of dev was 18 days old instead of
   108, and average capital tied up fell (2,797 → 2,585; 2,123 → 1,644 USDT). This held in every stress
   and sensitivity run. Over a third of H4-B's exits were at break-even.
3. **How much total return did that add or cost? A little, and not reliably.** +243 USDT (+2.4 points)
   in dev and +23 USDT (+0.2 points) in validation. Half the dev gain came from smaller unrealized losses
   on the lots still open at the end, not from extra realized profit; in validation H4-B realized *less*
   (−17 USDT) despite 37 more exits, and paid 73 USDT more in fees. At 2× slippage the validation gain is
   zero, and the sign flips under several pre-registered sensitivity runs (4 % spacing, both alternative
   aging schedules in validation). Verdict: H4-B frees capital faster, but the freed capital mostly
   recycled into more break-even round trips; the return improvement is not robust.

The holdout (2025-07 → 2026-11) was not run. Both variants run forward as PAPER portfolios (`testing`).

## 13. Pre-registration F — BTCUSDT USDⓈ-M perpetual, 90 USDT accounts — [PRE-REGISTERED] 2026-12-03, before any futures backtest

**Scope.** All execution is simulated (PAPER). No credentials, no real orders. Only dev (2022-01-01 → 2024-07-01)
and validation (2024-07-01 → 2025-07-01) are run; the holdout stays reserved. The five original hourly
breakout portfolios are archived (no new orders; all history kept). At archive time all five were flat:
0 BTC, 10,000 USDT, 0 fills.

### 13.1 Contract rules and cost model

Read from Binance's public `GET /fapi/v1/exchangeInfo` and `GET /fapi/v1/premiumIndex` on 2026-12-03 at 14:28 UTC;
mark price 52,879.50 at 14:28:41 UTC. The rules are also stored in `futures_rule_snapshots` on every refresh.

| Rule | Value | Source |
|---|---|---|
| Quantity step / min qty (LOT_SIZE, MARKET_LOT_SIZE) | 0.001 BTC | exchangeInfo |
| Minimum notional (MIN_NOTIONAL) | 50 USDT | exchangeInfo |
| Tick size | 0.10 | exchangeInfo |
| Maintenance margin rate used | **2.5 %** | exchangeInfo `maintMarginPercent` (legacy field). **Assumption:** the tier-1 bracket (`/fapi/v1/leverageBracket`) needs an API key, so it was not read. The commonly published tier-1 rate is lower (≈0.4 %), so 2.5 % puts liquidation closer: the conservative choice. |
| Liquidation | isolated margin, one-way; on liquidation the whole remaining isolated margin is lost | conservative simplification of Binance's clearance fee (`liquidationFee` 1.25 %) |
| Taker fee | **0.05 %** of notional per side | **Assumption:** Binance's fee FAQ (updated 2026-05-01) gives 0.02 % maker / 0.05 % taker for a regular user as an example; the live fee table did not render. All simulated orders are market (taker) orders. |
| Slippage | 3 bps adverse vs the fill reference; stress 6 bps | same as the spot research |
| Funding | each actual settlement from `/fapi/v1/fundingRate`, applied to positions open at that timestamp: `−side × qty × mark × rate` (long pays when the rate is positive). Mark = the published settlement mark; where it is empty (2,739 of 6,128 rows, mostly older ones) the mark-price kline open of that hour is used. Funding is credited to or debited from the isolated margin. | public history |

**Historical rules (assumption, labelled):** the backtest applies today's step (0.001), minimum notional (50),
fee and maintenance rate to every past hour. Binance changed some of these over time (the minimum notional was
lower in 2022). No public archive of past values was read, so earlier periods may look *harder* to trade than they were.

**Prices.** Signals use perpetual (contract) hourly closes; fills use the next perpetual hourly open ± slippage at
open + 31 s (the live decision latency); unrealized P&L and liquidation use the mark price. Funding at hh:00:00
therefore applies to a position closed by a fill at hh:00:31 but not to one opened by it. The rule is deterministic, so no ambiguity.

**Liquidation check (data resolution).** Only hourly mark candles exist. A position is liquidated in an hour if the
adverse extreme of that hour's *mark* candle (low for longs, high for shorts) reaches the liquidation price, even
if a later close would have recovered. This is conservative, and it is checked before the hour's close is used for any decision.

**Sizing, with no rounding up and no extra leverage.** Isolated leverage setting = the exposure cap (1 or 2).
The intended notional is `cap × equity`. The quantity is the largest multiple of 0.001 whose notional ≤ `cap × equity` and whose
margin plus opening fee (`notional/leverage + 0.05 % × notional`) ≤ free collateral. If that quantity is 0, or its notional is below
50 USDT, the order is **SKIPPED** and recorded with the reason and the numbers. It is never rounded up, and leverage is never raised.
A skipped entry is re-tried at the strategy's next decision time while the signal persists. Each re-try is a separate skip record.

**Accounts.** Each variant runs in its own independent 90 USDT account with the same dates, costs and cap.

### 13.2 Two hypotheses

**F1 — multi-day trend, both directions (`fut_tsmom30`).**
- *Behaviour targeted:* BTC trends persist for weeks, from slow diffusion of information and herding in leveraged flows. A short leg should earn in sustained down-trends what a long-only version sits out.
- *Decision:* once a day, at the close of the 23:00 UTC hourly bar. `r30` = perp close / perp close 720 hours earlier − 1.
- *Target:* long if `r30 > 0`. Long/short version: short if `r30 < 0`. Long/flat version: flat if `r30 < 0`.
- *Exit:* only when the target changes. A long/short flip is two orders: close, then open. There is no stop.

**F2 — crowded-premium reversal (`fut_premrev`).**
- *Behaviour targeted:* a perpetual trading at an extreme premium to spot means crowded leveraged longs paying high funding. Once short-term momentum fades they unwind and the price falls. The mirror case: an extreme discount, then an up-turn.
- *Decision:* every hour at the close.
- *Inputs:*
  - `P24` = mean of the last 24 hourly premium-index closes.
  - `hi`, `lo` = 95th and 5th percentiles of `P24` over the previous 2,160 hours (90 days), excluding the current hour.
  - `SMA24` = mean of the last 24 perp closes.
- *Entries:*
  - Short when `P24 > hi` and close < `SMA24`.
  - Long when `P24 < lo` and close > `SMA24`.
  - The long/flat version takes only the long entries.
- *Exit:* a fixed 72 hours after the entry fill (closed at the first open at least 72 h later). Signals while a position is open are ignored. There is no stop.

### 13.3 Runs (complete list; nothing else is run)

- **Primary grid:** 2 strategies × {long/flat, long/short} × cap {1×, 2×} × {dev, validation}, at 3 bps slippage. That is 16 runs.
- **Stress:** the same 16 runs at 6 bps slippage.
- **Sensitivity:** one alternative for each strategy's main parameter, long/short and long/flat at 1×:
  - F1 look-back of 20 days and 60 days;
  - F2 percentiles 90/10 and 97.5/2.5.
- **Benchmarks:**
  - 90 USDT held as cash.
  - 90 USDT of spot BTC bought at the first hour of the period (10 bps spot taker fee + 3 bps, step 0.00001, spot minimum 5 USDT) and marked at each spot close. The benchmark therefore pays costs too (one buy).

### 13.4 Pass / reject criteria (fixed now)

- **Feasible:** at least one executed entry in the period. **Not evaluable:** fewer than 10 closed round trips in a period, or fewer than 30 over dev + validation (the backtest-expert gate). A scenario with zero executed trades is labelled "no feasible trades".
- **A variant is rejected** if any of these hold:
  - net P&L after fees and funding ≤ 0 in dev or in validation;
  - its maximum drawdown is ≥ 50 % of starting capital;
  - it is liquidated even once at 1×.
  It is still reported, but marked "rejected".
- **Shorts help** for a strategy at a given cap only if all of these hold:
  - (long/short − long/flat) > 0 USDT in **both** periods;
  - the short side's total P&L (price P&L − fees + funding) over dev + validation is > 0;
  - both still hold at 6 bps slippage.
  Otherwise, shorts did not help.
- **Feasibility answer per cap:** the share of attempted entries that were skipped, and the number of executed entries per period.

## 14. Results F — [BACKTEST] run 2026-12-03 (after §13 was committed in `3466939`)

90 USDT per account. Taker 0.05 %/side, 3 bps slippage, actual funding settlements, mark-price liquidation
(conservative intra-hour touch, MMR 2.5 %), today's step/min-notional applied to history (assumption, §13.1).
Equity identity (end = 90 + long P&L + short P&L) holds to 1e-6 in every run. **No liquidations in any run.**
"Skipped" counts entry attempts; a skipped signal is re-tried at every later decision while it lasts.

| Period | Variant | Final | Net USDT (%) | Max DD USDT (%) | Long P&L | Short P&L | Fees | Net funding | Entries | Skipped / attempts | 6 bps |
|---|---|---|---|---|---|---|---|---|---|---|---|
| dev | F1 long/flat 1× | 163.95 | +73.95 (+82.2) | 30.90 (32.2) | +73.95 | — | 3.03 | −15.06 | 36 | 33 / 69 | +72.14 |
| dev | F1 long/short 1× | 191.89 | +101.89 (+113.2) | 61.42 (37.4) | +102.41 | −0.52 | 7.26 | −12.06 | 73 | 60 / 133 | +98.71 |
| dev | F2 long/flat 1× | 113.28 | +23.28 (+25.9) | 35.49 (29.9) | +23.28 | — | 4.11 | −0.95 | 51 | 0 / 51 | +21.15 |
| dev | F2 long/short 1× | 117.65 | +27.65 (+30.7) | 36.16 (29.1) | +31.12 | −3.47 | 8.32 | +3.32 | 89 | 0 / 89 | +20.52 |
| dev | F1 long/flat 2× | 189.97 | +99.97 (+111.1) | 69.86 (68.6) | +99.97 | — | 5.53 | −27.68 | 38 | 0 / 38 | +80.45 |
| dev | F1 long/short 2× | 257.43 | +167.43 (+186.0) | 162.52 (73.0) | +179.75 | −12.32 | 15.12 | −28.85 | 75 | 21 / 96 | +190.90 |
| dev | F2 long/flat 2× | 144.12 | +54.12 (+60.1) | 94.11 (55.7) | +54.12 | — | 11.80 | −2.85 | 51 | 0 / 51 | +48.66 |
| dev | F2 long/short 2× | 122.57 | +32.57 (+36.2) | 102.86 (55.7) | +59.57 | −27.01 | 22.54 | +9.68 | 89 | 0 / 89 | +27.29 |
| val | F1 long/flat 1× | 110.36 | +20.36 (+22.6) | 26.44 (28.4) | +20.36 | — | 1.21 | −3.76 | 16 | 19 / 35 | +18.69 |
| val | F1 long/short 1× | 54.22 | −35.78 (−39.8) | 44.80 (45.3) | −19.25 | −16.53 | 0.53 | −0.08 | 9 | 290 / 299 | −36.09 |
| val | F2 long/flat 1× | 92.86 | +2.86 (+3.2) | 21.75 (19.6) | +2.86 | — | 2.32 | −0.64 | 29 | 60 / 89 | +1.46 |
| val | F2 long/short 1× | 86.89 | −3.11 (−3.5) | 19.15 (18.9) | +8.40 | −11.51 | 1.86 | +0.47 | 26 | 345 / 371 | −4.22 |
| val | F1 long/flat 2× | 74.96 | −15.04 (−16.7) | 48.66 (50.7) | −15.04 | — | 1.84 | −4.46 | 20 | 0 / 20 | −16.15 |
| val | F1 long/short 2× | 41.61 | −48.39 (−53.8) | 79.54 (73.7) | −15.29 | −33.09 | 2.32 | −2.32 | 28 | 126 / 154 | −54.54 |
| val | F2 long/flat 2× | 92.30 | +2.30 (+2.6) | 43.49 (34.7) | +2.30 | — | 5.68 | −1.40 | 33 | 0 / 33 | −1.10 |
| val | F2 long/short 2× | 51.88 | −38.12 (−42.4) | 72.58 (58.8) | +11.50 | −49.61 | 6.24 | +1.88 | 48 | 20 / 68 | −41.61 |
| dev / val | Spot BTC buy & hold, 90 USDT | 121.97 / 153.28 | +31.97 (+35.5) / +63.28 (+70.3) | 62.64 (67.2) / 47.87 (30.9) | | | 0.09 | | 1 | | |
| dev / val | Cash | 90.00 | 0 | 0 | | | | | | | |

No scenario had zero feasible trades. Sensitivity (1×, long/short):
- F1 20-day: −10.19 (dev) / −17.94 (val). F1 60-day: +21.20 / +0.99.
- F2 90/10: +69.84 / +5.49. F2 97.5/2.5: +59.42 / −5.82.
- The short side was negative in validation in every sensitivity run.

**Verdicts (§13.4).**
- Passing: F1 long/flat 1× and F2 long/flat 1×. F2 long/flat 1× passes narrowly: +2.86 in validation, +1.46 at 6 bps.
- Rejected: every long/short variant (net ≤ 0 in validation), and every 2× variant (drawdown ≥ 50 %).
- backtest-expert: 1× variants are `VALIDATION_REQUIRED` (3.5 years < 5); 2× variants are `REJECT` (excessive drawdown). Reports in `docs/evaluations/futures/`.
- **Shorts helped in 0 of 4 strategy × cap cases.** The short side lost money over dev + validation in all four (F1 1× −17.05, F2 1× −14.98, F1 2× −45.41, F2 2× −76.62 USDT). Long/short beat long/flat in dev for three cases, but that came partly from the long side, through path-dependent whole-step sizing, not from the shorts.

**Feasibility.**
- 1×: one 0.001 BTC step needs BTC ≤ ~89,955. Between ~44,978 and 50,000 nothing valid fits. Dev: mostly feasible (F1 long/flat skipped 33 of 69 attempts). Validation: BTC spent about half the hours above 90k, so skips dominate (F1 long/short 290 / 299). Once an account fell to 54 USDT it could not trade again unless BTC fell below ~54k.
- 2×: always feasible at 90 USDT, but each step is 35–110 % of equity, so drawdowns exceeded 50 %.

## 15. Results F at 20 and 50 USDT — [BACKTEST] run 2026-12-07 (same frozen §13 rules)

Added on request: independent 20 and 50 USDT accounts. Nothing else changed: the same F1/F2 rules, dates, costs (taker 0.05 %/side, 3 bps slippage, actual funding settlements, mark-price liquidation), and the same 1× and 2× caps. Leverage equals the cap and is never raised to make an order fit. Dev and validation only; the holdout stays reserved. The sensitivity runs and backtest-expert reports remain 90 USDT only, as pre-registered.

Skips are now split by cause:
- **minimum**: the smallest valid order (0.001 BTC step, 50 USDT min notional) exceeds cap × equity.
- **margin**: the order fits the cap, but free collateral cannot pay margin plus the opening fee.

"Eligible signals" counts entry signals; an hourly strategy re-tries a skipped signal every hour while it lasts.

| USDT | Period | Variant | Final | Net USDT (%) | Max DD USDT (%) | Long P&L | Short P&L | Liq. | Eligible signals | Entries | Skipped min / margin |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 20 | dev | F1 long/flat 1× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | — | 0 | 479 | 0 | 479 / 0 |
| 20 | dev | F1 long/short 1× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | +0.00 | 0 | 911 | 0 | 911 / 0 |
| 20 | dev | F2 long/flat 1× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | — | 0 | 856 | 0 | 856 / 0 |
| 20 | dev | F2 long/short 1× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | +0.00 | 0 | 1623 | 0 | 1623 / 0 |
| 20 | dev | F1 long/flat 2× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | — | 0 | 479 | 0 | 479 / 0 |
| 20 | dev | F1 long/short 2× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | +0.00 | 0 | 911 | 0 | 911 / 0 |
| 20 | dev | F2 long/flat 2× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | — | 0 | 856 | 0 | 856 / 0 |
| 20 | dev | F2 long/short 2× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | +0.00 | 0 | 1623 | 0 | 1623 / 0 |
| 20 | val | F1 long/flat 1× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | — | 0 | 219 | 0 | 219 / 0 |
| 20 | val | F1 long/short 1× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | +0.00 | 0 | 364 | 0 | 364 / 0 |
| 20 | val | F2 long/flat 1× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | — | 0 | 588 | 0 | 588 / 0 |
| 20 | val | F2 long/short 1× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | +0.00 | 0 | 881 | 0 | 881 / 0 |
| 20 | val | F1 long/flat 2× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | — | 0 | 219 | 0 | 219 / 0 |
| 20 | val | F1 long/short 2× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | +0.00 | 0 | 364 | 0 | 364 / 0 |
| 20 | val | F2 long/flat 2× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | — | 0 | 588 | 0 | 588 / 0 |
| 20 | val | F2 long/short 2× **No feasible trades** | 20.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | +0.00 | 0 | 881 | 0 | 881 / 0 |
| 20 | dev | Spot BTC buy & hold | 27.09 | +7.09 (+35.4) | 13.88 (67.0) | | | 0 | | 1 | |
| 20 | val | Spot BTC buy & hold | 33.72 | +13.72 (+68.6) | 10.38 (30.5) | | | 0 | | 1 | |
| 50 | dev | F1 long/flat 1× **No feasible trades** | 50.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | — | 0 | 479 | 0 | 479 / 0 |
| 50 | dev | F1 long/short 1× **No feasible trades** | 50.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | +0.00 | 0 | 911 | 0 | 911 / 0 |
| 50 | dev | F2 long/flat 1× **No feasible trades** | 50.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | — | 0 | 856 | 0 | 856 / 0 |
| 50 | dev | F2 long/short 1× **No feasible trades** | 50.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | +0.00 | 0 | 1623 | 0 | 1623 / 0 |
| 50 | dev | F1 long/flat 2× | 149.95 | +99.95 (+199.9) | 40.04 (53.7) | +99.95 | — | 0 | 69 | 36 | 33 / 0 |
| 50 | dev | F1 long/short 2× | 124.96 | +74.96 (+149.9) | 88.66 (70.3) | +93.60 | -18.63 | 0 | 138 | 70 | 68 / 0 |
| 50 | dev | F2 long/flat 2× | 75.89 | +25.89 (+51.8) | 46.11 (53.3) | +25.89 | — | 0 | 51 | 51 | 0 / 0 |
| 50 | dev | F2 long/short 2× | 66.44 | +16.44 (+32.9) | 51.43 (55.0) | +28.94 | -12.50 | 0 | 89 | 89 | 0 / 0 |
| 50 | val | F1 long/flat 1× **No feasible trades** | 50.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | — | 0 | 219 | 0 | 219 / 0 |
| 50 | val | F1 long/short 1× **No feasible trades** | 50.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | +0.00 | 0 | 364 | 0 | 364 / 0 |
| 50 | val | F2 long/flat 1× **No feasible trades** | 50.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | — | 0 | 588 | 0 | 588 / 0 |
| 50 | val | F2 long/short 1× **No feasible trades** | 50.00 | +0.00 (+0.0) | 0.00 (0.0) | +0.00 | +0.00 | 0 | 881 | 0 | 881 / 0 |
| 50 | val | F1 long/flat 2× | 28.37 | -21.63 (-43.3) | 25.15 (47.5) | -21.63 | — | 0 | 196 | 5 | 191 / 0 |
| 50 | val | F1 long/short 2× | 23.71 | -26.29 (-52.6) | 35.84 (60.8) | -13.92 | -12.37 | 0 | 331 | 5 | 326 / 0 |
| 50 | val | F2 long/flat 2× | 45.41 | -4.59 (-9.2) | 21.75 (34.2) | -4.59 | — | 0 | 85 | 30 | 55 / 0 |
| 50 | val | F2 long/short 2× | 39.03 | -10.97 (-21.9) | 22.19 (36.2) | +8.43 | -19.40 | 0 | 487 | 20 | 467 / 0 |
| 50 | dev | Spot BTC buy & hold | 67.80 | +17.80 (+35.6) | 34.87 (67.3) | | | 0 | | 1 | |
| 50 | val | Spot BTC buy & hold | 84.96 | +34.96 (+69.9) | 26.45 (30.8) | | | 0 | | 1 | |

**Reading it.**
- **20 USDT: no feasible trades under either cap, in either period.** 2 × 20 = 40 USDT is below the 50 USDT minimum order at any price. Every account ends at exactly 20.00 USDT (0 %). Every skip is an exchange-minimum skip.
- **50 USDT at 1×: no feasible trades.** 0.001 BTC is valid only when BTC ≥ 50,000, and a 1× account of 50 USDT can fund it only when BTC ≤ ~49,975.
- **50 USDT at 2×: feasible, and worse than spot.** Dev gains were large, with drawdowns above 50 %. Every variant lost money in validation: F1 long/flat −21.63 USDT (−43.3 %), F2 long/flat −4.59 (−9.2 %). Spot buy & hold made +34.96 USDT (+69.9 %). The short side lost in all four 2× cases: −18.63 and −12.37 USDT for F1, −12.50 and −19.40 USDT for F2.
- No liquidations at any account size. No margin skips occurred in the backtests: at these sizes the binding limit is always the exchange minimum against the cap.

**Reconciliation (90 USDT).** The clean rerun on 2026-12-07 reproduces the §14 table. F1 long/flat 1× validation is again 110.36 USDT (16 entries, 19 skips, now 18 minimum + 1 margin). Adding the capital column and the skip split did not change any 90 USDT result.

## 16. Deletion of H1 and pre-registration of H5 / H6 — [PRE-REGISTERED] 2026-12-07, before any H5/H6 backtest

### 16.1 H1 breakout variants deleted

The five archived hourly breakout variants (`breakout_baseline@1`, `breakout_confirmed@1`, `breakout_confirmed_prem@1`,
`breakout_flow@1`, `breakout_xvenue@1`; §3–§5, rejected) were permanently deleted on 2026-12-07 by migration
`006_delete_breakout_variants.sql`, scoped to exactly those five ids: their 5 paper portfolios, balances, 10 decisions,
equity snapshots, 22 stored backtest runs and 5 strategy rows. Their code (`strategy/breakout.ts`), tests, registry
entries, dashboard entries and the stored evaluator report `docs/evaluations/bl-backtest_eval_*.md` were removed.
Shared engine code and shared market data (Coinbase and premium candles) were kept. §3–§10 above remain as the
historical record of what was tested and why it was rejected.

### 16.2 Common setup (both hypotheses)

- **Capital.** Primary starting balance **90 USDT**. Every spot strategy (H2, H3, H4-A, H4-B, H5, H6) is re-run at
  90 USDT and at 10,000 USDT (continuity with §10/§12); the dashboard shows one capital at a time.
- **Spot order rules** (Binance `GET /api/v3/exchangeInfo?symbol=BTCUSDT`, read 2026-12-07 09:12 UTC): LOT_SIZE step
  and min qty 0.00001 BTC; NOTIONAL minimum 5 USDT, applied to market orders; tick 0.01. Every backtest order's
  quantity is floored to the step. An order whose notional is below 5 USDT is **not sent** and is counted
  (`SKIP_MIN_ORDER`). This applies to all order paths: entry, exit, rebalance and ladder legs. A BTC remainder that
  cannot be sold stays in equity as dust. The NOTIONAL filter uses a 5-minute average price; the backtest checks the
  fill price instead (assumption).
- **Fills and costs.** These are unchanged from §4/§9: decisions are taken at the close of the 23:00 UTC hourly bar,
  fills are at the next hourly open ± 3 bps, and the taker fee is 10 bps per side (charged in BTC on buys, USDT on
  sells). Stress runs use 6 bps slippage.
- **Data.** Binance BTCUSDT 1h bars. Spot warm-up history was extended back to 2020-07-01 so H5's 360-day channel is
  defined at the dev start. There are no missing 23:00 bars between 2020-07 and 2025-06.
- **Periods.** Dev runs 2022-01-01 → 2024-07-01 and validation runs 2024-07-01 → 2025-07-01. **The holdout
  (2025-07-01 → 2026-12-01) stays reserved and is not run.**
- **Benchmarks.** These are cash, BTC buy-and-hold (no costs) and exposure-matched BTC (the strategy's average BTC
  share, held constantly, no costs). The existing strategy with comparable exposure is the one among H2, H3, H4-A and
  H4-B whose average exposure in the same period and capital is closest to the candidate's. A run with no executed
  order is excluded from this choice. This comparison is reported but is not a pass criterion.

### 16.3 Sources examined (summary; details in the final report)

- *Catching Crypto Trends* (Zarattini, Pagani & Barbon, Concretum Research, 2025; SSRN 5209907; PDF
  concretumgroup.com/wp-content/uploads/2026/02/Catching-Crypto-Trends.pdf). The paper gives explicit formulas
  (§4.2–4.3, §5.1). → **H5**
- *Seasonality, Trend-following, and Mean reversion in Bitcoin* (Padyšák & Vojtko, SSRN 4081000). The PDF could not
  be read: SSRN and Quantpedia blocked automated access. The rules below come from two independent secondary
  summaries that agree (Quant Buffet strategy page; Papers With Backtest blog). → **H6** ("at MIN" rule)
- The same paper's 21:00→23:00 UTC seasonality rule is **not tested**. An independent pre-registered replication
  (github.com/nishimweprince/trading-algos PR #98, Binance 5-min data, 2022–2026) measured a gross edge of +1.4 bp per
  trade (t 0.84). That is negative after taker fees in every year and far below our ~26 bp spot round-trip cost.

### 16.4 H5 — Donchian trend ensemble with volatility targeting (`donchian_ens25@1`)

> BTC trends persist across horizons from days to a year. A long-only ensemble of Donchian breakout models with
> ratcheting trailing stops, sized to a constant volatility, captures part of those trends while sitting out
> drawdowns. It should earn more than holding the same average BTC share, with a smaller drawdown than BTC.

| Rule | Taken from the source | Our choice |
|---|---|---|
| Channel | Up/Down = max/min of the last *n* closes, today included; Mid = ½(Up + Down) | daily close = Binance 00:00 UTC |
| Lookbacks | n ∈ {5, 10, 20, 30, 60, 90, 150, 250, 360} days, equal-weighted (Combo) | — |
| Entry (per model) | Close_t = Up_t(n) → long | — |
| Stop / exit (per model) | the initial stop is Mid at entry; then Stop_{t+1} = max(Stop_t, Mid_t), never lowered; exit at the first Close_t ≤ Stop_t | — |
| Sizing (per model) | w = min(25 % / σ, cap) × Pos | **cap 100 %** (source: 200 %; spot without leverage) |
| σ | "3-month annualized volatility" | **90 daily simple returns, sample st.dev × √365** |
| Portfolio | target = mean of the 9 model weights | additionally capped by `MAX_EXPOSURE` = 100 % |
| Rebalancing | signal changes (any entry or exit) trade immediately; volatility-driven changes only if the allocation differs from the target by more than 20 % | **20 % read as relative to the target**: \|current − target\| / target > 0.20 |
| Model state | — | each model's position and stop are rebuilt by replaying the last **540 daily closes**, starting flat (the paper does not specify how to initialise state; this makes backtest and live identical) |
| Costs | 10 bps per trade | 10 bps/side + 3 bps slippage + spot minimums (§16.2) |

Parameters chosen by us: the cap (100 %), the vol window (90 days, √365) and the replay length (540 days). We
tuned none of them.

### 16.5 H6 — buy the 10-day low close, hold one day (`lowclose10_1d@1`)

> After BTC closes at its lowest level in 10 days, short-term overreaction tends to reverse the next day, so being
> long for exactly that day earns more than holding the same average BTC share.

| Rule | Taken from the source | Our choice |
|---|---|---|
| Signal | daily close = the minimum of the last 10 daily closes (today included) | test: close ≤ min of the previous 9 closes |
| Position | long for one day | **100 % of equity**; at the next daily close: sell unless that close is again a 10-day low (then hold; no sell-and-rebuy) |
| Data | Gemini daily prices, 2015–2022 | Binance 00:00 UTC closes |
| Missing data | — | entry SKIPPED if any of the 10 closes is missing; an open position is sold at the next daily close anyway |

Our period (2022–2025) is out of sample for this source (its data ends in early 2022). H5's source sample
(2015 → March 2025) **covers our dev and validation periods**, so for H5 both periods are *in sample with respect to
the published rule*. Only the holdout and forward paper trading would be out of sample for H5. This is disclosed
before running.

### 16.6 Runs (complete list)

- Primary: H5, H6 × {dev, validation} × {90, 10,000 USDT}. H2, H3, H4-A and H4-B are re-run on the same grid with
  the spot minimums now enforced. Their rules are unchanged.
- Stress: 6 bps slippage, the same grid.
- Sensitivity (reported, never used to choose): H5 target vol 20 % and 30 %, rebalance threshold 10 % and 30 %;
  H6 channel 5 and 20 days.
- Evaluators: backtest-expert (dev + validation combined, 90 USDT). residual-edge-analyzer (newly installed; daily
  strategy returns regressed on BTC daily returns, per period, 90 USDT): diagnostic only, never a gate.

### 16.7 Pass / fail criteria (fixed now; 90 USDT)

A candidate **passes** only if all of these hold, otherwise it is labelled **rejected**:
1. net P&L after all costs > 0 in dev **and** validation (beats cash);
2. net return > exposure-matched BTC in dev **and** validation;
3. max drawdown < BTC buy-and-hold max drawdown in dev **and** validation;
4. criterion 2 still holds in both periods at 6 bps slippage;
5. in validation, at least 2 of its 4 sensitivity runs (H6: 1 of 2) also satisfy criterion 2. The pre-registered
   value must not be an isolated peak.

A passing candidate becomes a 90 USDT paper portfolio. It is only *eligible* for the reserved holdout; running the
holdout is the owner's separate decision. A rejected candidate is still shown in the backtest panel, labelled
"rejected", and gets no paper portfolio.

## 17. Results H5 / H6 (and H2–H4 at 90 USDT) — [BACKTEST] run 2026-12-07, after §16 was written

§16 was written and hashed before any H5/H6 run (SHA-256 of the section text `02a428ef…62bb606`, 09:12:52 UTC). Fills
at the next hourly open ± 3 bps, 10 bps taker fee per side, spot step/minimum enforced. Holdout not run.

**What 90 USDT became** (ending balance marked to market; fees in USDT; fills = executed orders; round trips = flat → flat;
"below min." = orders the strategy wanted that the 5 USDT minimum would have refused)

| Period | Strategy | Ending | Net P&L | Net % | Max DD | Fees | Fills | Round trips | Below min. | Avg exp. | Exp-matched BTC (DD) | 6 bps |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| dev | **H5** Donchian ensemble | 122.00 | +32.00 | +35.6 % | 10.7 % | 1.44 | 156 | 16 | 308 | 23 % | +14.1 % (20.7 %) | +35.2 % |
| dev | **H6** 10-day low, 1 day | 56.94 | −33.06 | −36.7 % | 52.6 % | 8.41 | 152 | 76 | 0 | 14 % | +9.2 % (13.4 %) | −39.5 % |
| dev | H2 trend 100d | 166.82 | +76.82 | +85.4 % | 30.5 % | 3.02 | 28 | 14 | 0 | 51 % | +27.2 % (41.2 %) | +83.8 % |
| dev | H3 vol target | 122.37 | +32.37 | +36.0 % | 63.7 % | 0.26 | 25 | 0 | 28 | 89 % | +34.9 % (62.7 %) | +35.8 % |
| dev | H4-A / H4-B | 90.00 | 0.00 | 0 % | 0 % | 0 | 0 | 0 | — | 0 % | **no feasible trades** (1,000 USDT lots > 90 USDT) | |
| dev | BTC buy & hold (no costs) | 121.09 | +31.09 | +34.5 % | 67.4 % | 0 | | | | 100 % | | |
| val | **H5** Donchian ensemble | 102.09 | +12.09 | +13.4 % | 11.1 % | 0.56 | 58 | 5 | 102 | 25 % | +16.9 % (8.2 %) | +13.5 % |
| val | **H6** 10-day low, 1 day | 89.52 | −0.48 | −0.5 % | 20.4 % | 4.11 | 50 | 25 | 0 | 14 % | +9.2 % (4.5 %) | −1.9 % |
| val | H2 trend 100d | 126.56 | +36.56 | +40.6 % | 18.1 % | 1.80 | 19 | 9 | 0 | 64 % | +44.8 % (20.4 %) | +39.6 % |
| val | H3 vol target | 152.38 | +62.38 | +69.3 % | 29.4 % | 0.26 | 13 | 0 | 0 | 94 % | +66.1 % (29.2 %) | +69.3 % |
| val | H4-A / H4-B | 90.00 | 0.00 | 0 % | 0 % | 0 | 0 | 0 | — | 0 % | **no feasible trades** | |
| val | BTC buy & hold (no costs) | 153.23 | +63.23 | +70.3 % | 30.9 % | 0 | | | | 100 % | | |
| both | Cash | 90.00 | 0.00 | 0 % | 0 % | 0 | | | | 0 % | | |

At 10,000 USDT the H2, H3 and H4 rows reproduce §10/§12 to the cent, so the new minimum-order checks changed nothing at
that size. H5 at 10,000: dev 13,615.34 (+36.2 %), val 11,130.86 (+11.3 %, exp-matched +16.9 %). H6 at 10,000: dev
6,306.92 (−36.9 %), val 9,907.09 (−0.9 %). At 90 USDT, H5's small vol-driven rebalances are often below 5 USDT and
are refused (308 / 102). That is why its fill count and fees are lower than at 10,000.

**Sensitivity (90 USDT; validation net vs exposure-matched).** H5 target vol 20 %: +11.5 vs +13.7 ✗; 30 %: +15.0 vs
+20.4 ✗; threshold 10 %: +13.2 vs +16.7 ✗; 30 %: +13.4 vs +16.9 ✗. In dev every variant beat exposure-matched BTC
by 18–29 points. H6 channel 5 d: −7.8 vs +15.3 ✗ (dev −36.9 %); 20 d: +8.7 vs +6.2 ✓ (dev −35.2 %).

**Comparable-exposure existing strategy (§16.2).** At 90 USDT, H4 is excluded (no executed orders), so the closest
existing strategy is H2 for both candidates in both periods. H2 made +76.82 / +36.56 USDT; H5 made +32.00 / +12.09 and
H6 −33.06 / −0.48. At 10,000 USDT the closest is H4-A/H4-B (15–20 % exposure). H5 beat them in dev (+36.2 % vs
+7.3/+9.7 %) and trailed them in validation (+11.3 % vs +12.3/+12.6 %).

**residual-edge-analyzer** (daily returns vs BTC daily returns, primary model; alternate model adds max(BTC, 0); 365-day
annualisation; diagnostic only):

| Strategy | Period | Alpha / yr | HAC t | β to BTC | R² | Status |
|---|---|---|---|---|---|---|
| H5 | dev | +8.3 % | +1.13 | 0.18 | 0.47 | RESIDUAL_FRAGILE |
| H5 | val | −1.5 % | −0.22 | 0.23 | 0.64 | RESIDUAL_FRAGILE |
| H6 | dev | −21.1 % | −1.39 | 0.23 | 0.24 | RESIDUAL_FRAGILE |
| H6 | val | −9.8 % | −0.60 | 0.17 | 0.18 | RESIDUAL_FRAGILE |
| H3 (for reference) | val | +1.9 % | +0.50 | 0.94 | 0.99 | BASELINE_EXPLAINED |

**backtest-expert evaluator** (dev + validation combined, 90 USDT, 3 years; `docs/evaluations/h5-*`, `h6-*`):
H5 `NOT_EVALUABLE`, score 32 (21 round trips < 30; 9 parameters; negative expectancy per flat→flat round trip, −2.7 %,
because most of its return came from partial vol-driven sells while it stayed invested) · H6 `REJECT`, score 40
(max drawdown 52.6 % ≥ the 50 % ceiling; expectancy −0.37 % per trade over 101 trades).

### Verdicts against §16.7

- **H5 — rejected.** It passes criteria 1 and 3 in both periods: positive, and a drawdown of 10.7 / 11.1 % against
  BTC's 67.4 / 30.9 %. It fails criterion 2 in validation (+13.4 % vs +16.9 % exposure-matched) and also at 6 bps
  (criterion 4). It fails criterion 5 as well: 0 of 4 sensitivity runs beat exposure-matched in validation. Its large
  dev advantage came from the 2022 bear market, which it sat out. In the 2024–25 bull market, its trend filter and
  vol-targeting kept it at ~25 % BTC and timed that exposure slightly worse than a constant 25 %. Reading: a strong
  drawdown control, not demonstrated timing skill. The rules are the source's, and the source's sample covers our
  periods, so this is also a failed in-sample replication of the published BTC result at spot costs.
- **H6 — rejected.** It fails criteria 1, 2 and 4 in dev (−36.7 %; drawdown 52.6 %) and criteria 1, 2 and 4 in
  validation. Win rate 62–64 %, but the losing days are larger, and the 76 + 25 round trips at ~26 bp each cost
  12.5 USDT in fees on a 90 USDT account. Out of sample for its source (data after 2022), the published "at MIN" edge
  did not survive.
- **Paper trading:** no new paper portfolio. Neither candidate passed. Both are shown in the dashboard's backtest panel
  labelled **Rejected**.
- **At 90 USDT, H4-A/H4-B cannot trade at all** (frozen 1,000 USDT lots). Their 10,000 USDT results (§12) stand. A
  capital-scaled ladder would be a new hypothesis with a new id.

## 18. H2 / H3: reproduction, data coverage and long history before the holdout — [BACKTEST] 2026-12-07

### 18.1 Which versions produced the earlier numbers, and reproduction

The 2026-12-03 results in §10 came from `trend_sma100d@1` (`{"smaDays":100}`) and `voltarget_50@1`
(`{"targetVol":0.5,"volDays":30,"band":0.1,"maxExposure":1}`), stored as `backtest_runs` ids 16/23 (H2) and
17/24 (H3) with cost model `{feeBps:10, slippageBps:3, fill:"next 1h open +/- slippage"}`. The strategy code
(`server/src/strategy/daily.ts`) has never been committed: the commits only contain the research document
(`4c37c7f` pre-registration). The source is therefore identified by its SHA-256, not by a commit.
`daily.ts` is unchanged since 2026-12-03 (it was not edited in the §16/§17 work). Since then, `backtest.ts` gained
the minimum-order checks and the history fetch was extended back to the listing.

Reproduction with today's code and today's data (`node dist/backtest/long-history.js baseline`, record
`docs/baselines/h2-h3-baseline.json`, source fingerprint and per-period data hash inside):

| Run (10,000 USDT, independent) | Reported 2026-12-03 | Reproduced | Fills | Fees |
|---|---|---|---|---|
| H2 dev 2022-01-01→2024-07-01 | 18,551.98 | **18,551.98** | 28 | 337.36 |
| H2 validation 2024-07-01→2025-07-01 | 14,058.02 | **14,058.02** | 19 | 201.57 |
| H3 dev | 13,673.12 | **13,673.12** | 30 | 31.84 |
| H3 validation | 16,947.39 | **16,947.39** | 13 | 29.70 |

Identical to the cent, including fills and fees, so there is no discrepancy to reconcile. The minimum-order
rule never binds at 10,000 USDT, and extending history backwards does not change a window that already had full
warm-up (H2 needs 2,424 bars, from 2021-09-22; H3 needs 744, from 2021-12-01).

### 18.2 Data: Binance BTCUSDT spot 1h, earliest to latest closed bar

- First bar: **2017-08-17 04:00 UTC** (BTCUSDT listing). Latest fully closed bar at the time of the run: 2026-12-07 08:00 (closed 09:00).
- 81,453 bars of 81,581 expected. **28 gaps, 128 missing hours, all of them exchange outages** (Binance serves no
  bar). The largest is 33 h, from 2018-02-08 01:00 to 2018-02-09 09:00. **No gap since 2023-03-24 (1 h)**, so dev,
  validation and holdout are gap-free at every daily close. Timestamps are bar open times in UTC on exact hour
  boundaries. The OHLC sanity check (high ≥ max(open, close), low ≤ min(open, close), low > 0) finds 0 violations.
  4 bars have zero volume, in 2017–2018.
- **Missing daily-close bar: 2018-02-08 23:00 only.** Under the frozen rules this produces:
  - H2: no decision on 2018-02-09, and no valid SMA for the next 99 daily closes (2018-02-10→2018-05-19). H2 then holds a
    position but cannot enter.
  - H3: no valid volatility on 2018-02-10→03-10 or 2018-07-05→07-26, when fewer than 700 of the 720 returns were
    available.
- **Warm-up:** H3 is first valid at the 2017-09-16 close and H2 at the 2017-11-25 close. **Tradable start used for
  continuous runs: 2017-12-01 00:00 UTC** (first full month with both warm).

### 18.3 Long history (continuous: one balance carries cash, BTC, fees and open positions across years)

Costs: 10 bps fee per side, 3 bps slippage, fill at the next hourly open, quantity floored to 0.00001 BTC, orders
below 5 USDT not sent. Benchmarks:
- **BTC buy & hold** pays one buy: next open + 3 bps, plus the 10 bps fee.
- **Exposure-matched** (constant average BTC share, rebalanced hourly) and **cash** pay nothing.
Full detail, including all balances, is in `docs/baselines/h2-h3-long-history-pre-holdout.json`.


### Continuous 2017-12-01T00:00Z → 2025-07-01T00:00Z
| Balance | Strategy | Ending | Net P&L | Net % | Fees | Max DD | Longest underwater | % time ≥10% below peak | Fills / round trips | Skipped (min order) | Avg exp. | Exp-matched |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 90 | BTC buy & hold (with costs) | 978.40 | 888.40 | +987.1% | 0.09 | 83.9% | 1080 d (2017-12-17→2020-12-01) | 86% | 1 / — | 0 | 100% | |
| 90 | H2 | 2,230.54 | 2,140.54 | +2378.4% | 75.66 | 56.5% | 525 d (2017-12-17→2019-05-26) | 82% | 95 / 47 | 0 | 55% | +514.8% (57.8%) |
| 90 | H3 | 776.75 | 686.75 | +763.1% | 3.07 | 74.3% | 845 d (2021-11-10→2024-03-04) | 82% | 113 / 0 | 2 | 81% | +852.9% (75.1%) |
| 500 | BTC buy & hold (with costs) | 5,438.70 | 4,938.70 | +987.7% | 0.50 | 83.9% | 1080 d (2017-12-17→2020-12-01) | 86% | 1 / — | 0 | 100% | |
| 500 | H2 | 12,395.98 | 11,895.98 | +2379.2% | 420.60 | 56.5% | 525 d (2017-12-17→2019-05-26) | 82% | 95 / 47 | 0 | 55% | +514.8% (57.8%) |
| 500 | H3 | 4,481.86 | 3,981.86 | +796.4% | 17.22 | 74.4% | 845 d (2021-11-10→2024-03-04) | 81% | 112 / 0 | 0 | 81% | +854.1% (75.1%) |
| 1000 | BTC buy & hold (with costs) | 10,877.40 | 9,877.40 | +987.7% | 1.00 | 83.9% | 1080 d (2017-12-17→2020-12-01) | 86% | 1 / — | 0 | 100% | |
| 1000 | H2 | 24,793.62 | 23,793.62 | +2379.4% | 841.29 | 56.5% | 525 d (2017-12-17→2019-05-26) | 82% | 95 / 47 | 0 | 55% | +514.8% (57.8%) |
| 1000 | H3 | 8,961.39 | 7,961.39 | +796.1% | 34.45 | 74.4% | 845 d (2021-11-10→2024-03-04) | 81% | 112 / 0 | 0 | 81% | +854.1% (75.1%) |
| 10000 | BTC buy & hold (with costs) | 108,779.86 | 98,779.86 | +987.8% | 10.00 | 83.9% | 1080 d (2017-12-17→2020-12-01) | 86% | 1 / — | 0 | 100% | |
| 10000 | H2 | 247,946.10 | 237,946.10 | +2379.5% | 8,413.44 | 56.5% | 525 d (2017-12-17→2019-05-26) | 82% | 95 / 47 | 0 | 55% | +514.8% (57.8%) |
| 10000 | H3 | 89,621.40 | 79,621.40 | +796.2% | 344.65 | 74.4% | 845 d (2021-11-10→2024-03-04) | 81% | 112 / 0 | 0 | 81% | +854.1% (75.1%) |

**Original periods at the practical balances** (independent runs; the 10,000 rows equal §18.1):

| Period | Balance | Strategy | Ending | Net P&L | Net % | Fees | Max DD | Longest underwater | Fills / round trips | Skipped (min order) | Exp-matched |
|---|---|---|---|---|---|---|---|---|---|---|---|
| dev | 90 | H2 | 166.82 | +76.82 | +85.4% | 3.02 | 30.5% | 354 d | 28 / 14 | 0 | +27.2% |
| dev | 90 | H3 | 122.37 | +32.37 | +36.0% | 0.26 | 63.7% | 736 d | 25 / 0 | 28 | +34.9% |
| dev | 90 | BTC B&H | 121.97 | +31.97 | +35.5% | 0.09 | 67.2% | 654 d | 1 / — | 0 |  |
| dev | 500 | H2 | 927.33 | +427.33 | +85.5% | 16.85 | 30.5% | 354 d | 28 / 14 | 0 | +27.2% |
| dev | 500 | H3 | 684.50 | +184.50 | +36.9% | 1.59 | 64.0% | 736 d | 30 / 0 | 0 | +34.9% |
| dev | 500 | BTC B&H | 678.13 | +178.13 | +35.6% | 0.50 | 67.3% | 654 d | 1 / — | 0 |  |
| dev | 1000 | H2 | 1,854.97 | +854.97 | +85.5% | 33.72 | 30.5% | 354 d | 28 / 14 | 0 | +27.2% |
| dev | 1000 | H3 | 1,367.17 | +367.17 | +36.7% | 3.18 | 64.1% | 736 d | 30 / 0 | 0 | +34.9% |
| dev | 1000 | BTC B&H | 1,356.43 | +356.43 | +35.6% | 1.00 | 67.4% | 654 d | 1 / — | 0 |  |
| validation | 90 | H2 | 126.56 | +36.56 | +40.6% | 1.80 | 18.1% | 162 d (open) | 19 / 9 | 0 | +44.8% |
| validation | 90 | H3 | 152.38 | +62.38 | +69.3% | 0.26 | 29.4% | 119 d | 13 / 0 | 0 | +66.1% |
| validation | 90 | BTC B&H | 153.28 | +63.28 | +70.3% | 0.09 | 30.9% | 121 d | 1 / — | 0 |  |
| validation | 500 | H2 | 702.68 | +202.68 | +40.5% | 10.07 | 18.1% | 162 d (open) | 19 / 9 | 0 | +44.8% |
| validation | 500 | H3 | 847.46 | +347.46 | +69.5% | 1.48 | 29.4% | 119 d | 13 / 0 | 0 | +66.2% |
| validation | 500 | BTC B&H | 852.22 | +352.22 | +70.4% | 0.50 | 30.9% | 121 d | 1 / — | 0 |  |
| validation | 1000 | H2 | 1,405.91 | +405.91 | +40.6% | 20.15 | 18.1% | 162 d (open) | 19 / 9 | 0 | +44.8% |
| validation | 1000 | H3 | 1,694.63 | +694.63 | +69.5% | 2.97 | 29.4% | 119 d | 13 / 0 | 0 | +66.2% |
| validation | 1000 | BTC B&H | 1,704.44 | +704.44 | +70.4% | 1.00 | 30.9% | 121 d | 1 / — | 0 |  |

### Calendar years at 1000 USDT (slices of the continuous run)
| Year | H2 | H2 max DD | H3 | H3 max DD | BTC B&H | B&H max DD |
|---|---|---|---|---|---|---|
| 2017 (from 2017-12-01) | +27.1% | 39.7% | +15.0% | 15.7% | +39.3% | 39.7% |
| 2018 | -32.2% | 46.3% | -54.9% | 60.3% | -73.0% | 81.4% |
| 2019 | +133.5% | 34.4% | +107.4% | 41.6% | +94.3% | 53.2% |
| 2020 | +167.0% | 27.8% | +169.2% | 54.3% | +302.0% | 60.5% |
| 2021 | +76.9% | 37.5% | +34.2% | 36.9% | +59.8% | 54.7% |
| 2022 | -21.0% | 30.5% | -62.3% | 65.2% | -64.2% | 67.4% |
| 2023 | +81.9% | 28.4% | +142.6% | 21.1% | +155.6% | 21.7% |
| 2024 | +64.1% | 37.3% | +116.3% | 31.8% | +121.3% | 32.3% |
| 2025 (to 2025-07-01) | +10.6% | 18.0% | +16.7% | 29.4% | +14.5% | 30.9% |

### Rolling 12-month windows (monthly starts)
| Balance | Strategy | Windows | Negative | Beat B&H | Min | P25 | Median | P75 | Max | Worst window start | Worst max DD in a window |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 90 | H2 | 80 | 14 | 36 | -32.2% | +5.3% | +50.5% | +128.7% | +479.5% | 2018-01-01 | 53.5% |
| 90 | H3 | 80 | 26 | 27 | -67.0% | -20.1% | +41.0% | +124.4% | +413.3% | 2021-12-01 | 70.6% |
| 90 | B&H | 80 | 23 | — | -73.0% | -15.8% | +52.8% | +134.8% | +815.5% | 2018-01-01 | 81.4% |
| 500 | H2 | 80 | 14 | 36 | -32.2% | +5.3% | +50.5% | +128.8% | +479.5% | 2018-01-01 | 53.5% |
| 500 | H3 | 80 | 26 | 27 | -67.0% | -20.2% | +41.6% | +124.5% | +415.3% | 2021-12-01 | 70.6% |
| 500 | B&H | 80 | 23 | — | -73.0% | -15.8% | +52.8% | +134.9% | +816.2% | 2018-01-01 | 81.4% |
| 1000 | H2 | 80 | 14 | 36 | -32.2% | +5.3% | +50.5% | +128.8% | +479.5% | 2018-01-01 | 53.5% |
| 1000 | H3 | 80 | 26 | 27 | -67.0% | -20.2% | +41.6% | +124.5% | +415.3% | 2021-12-01 | 70.6% |
| 1000 | B&H | 80 | 23 | — | -73.0% | -15.8% | +52.8% | +134.9% | +816.2% | 2018-01-01 | 81.4% |
| 10000 | H2 | 80 | 14 | 36 | -32.2% | +5.3% | +50.5% | +128.8% | +479.5% | 2018-01-01 | 53.5% |
| 10000 | H3 | 80 | 26 | 27 | -67.0% | -20.2% | +41.6% | +124.5% | +415.3% | 2021-12-01 | 70.6% |
| 10000 | B&H | 80 | 23 | — | -73.0% | -15.8% | +52.8% | +134.9% | +816.3% | 2018-01-01 | 81.4% |


**What the long history adds to §10:**
- **H2** beat its exposure-matched benchmark by a wide margin over 7.6 years: +2,379 % vs +515 % at 55 % average
  exposure. It also beat buy & hold (+988 %), with a smaller max drawdown (56.5 % vs 83.9 %; the 56.5 % fell in
  2018). It had 14 of 80 negative 12-month windows vs 23 for BTC. The worst window lost 32 % (2018) vs −73 % for BTC.
  It is weak in strong bull years (2020: +167 % vs +302 %) and in validation, where it trailed exposure-matched
  holding. Most of its edge comes from staying out of the 2018 and 2022 bear markets.
- **H3** ended below its exposure-matched benchmark over the full history (+796 % vs +854 %) and below buy & hold.
  Its drawdown (74 %) was about the same as exposure-matched holding (75 %). Volatility targeting at 50 % did not cut
  drawdowns in 2018 (−55 %) or 2022 (−62 %). The two near-normal periods in §10 were not representative.
- **Balance size barely matters for these two:** at 90 USDT, H3 skipped 2 rebalances in 7.6 years (28 in dev).
  H2 never skipped, since all-in/all-out orders are always above 5 USDT once the balance is.
- Doubling slippage to 6 bps cost H2 about 70 points of a +2,379 % return and H3 about 4 points.

## 19. Holdout freeze for H2 / H3 — [PRE-REGISTERED] 2026-12-07T09:45Z, before any holdout result

The holdout (2025-07-01 00:00 → 2026-12-01 00:00 UTC) has not been run for any spot strategy. The text between
the markers below is hashed. `long-history.js holdout` refuses to run unless `FROZEN_RULES_SHA256` matches
it, and it appends every run to `docs/HOLDOUT_LOG.md`.

<!-- H2H3-HOLDOUT-FREEZE:BEGIN -->
**Frozen rules.**
- H2 `trend_sma100d@1` and H3 `voltarget_50@1`, exactly as written in §9.
- Implementation: source fingerprint `00c28db1fc780e6dd85c8228885606da7aef1a61b34e874f84eb389f5a05426f` (SHA-256 over the per-file hashes of daily.ts, types.ts, registry.ts,
  backtest.ts, periods.ts, fill-model.ts, metrics.ts, config.ts, candles.ts and long-history.ts, as listed in
  `docs/baselines/h2-h3-long-history-pre-holdout.json`).

**Frozen cost model.** Decide at the 23:00 UTC bar close; fill at the next 1h open with 3 bps adverse
slippage; 10 bps taker fee per side (in BTC on buys, in USDT on sells); quantity floored to 0.00001 BTC; orders
below 5 USDT notional are not sent and are counted; long or flat, maximum exposure 100 %.

**Benchmarks.**
- Cash.
- BTC buy & hold with one buy at the first open + 3 bps + 10 bps fee.
- Exposure-matched BTC: the strategy's average BTC share, held constant and rebalanced hourly, without costs.

**Data.** Binance BTCUSDT spot 1h bars as stored, with the 100-day/30-day warm-up taken from before 2025-07-01.

**Runs (complete list).**
- Each strategy at 90, 500, 1,000 and 10,000 USDT, starting from cash on 2025-07-01 00:00 and ending 2026-12-01 00:00.
- Plus the same at 6 bps slippage.
- Data after 2026-12-01 is reported separately as "post-holdout", and the full continuous run from 2017-12-01 as
  "includes the opened holdout". Neither is part of the test.

**Pass / fail criteria, evaluated at 1,000 USDT.**
1. Net P&L > 0 (beats cash).
2. Net return > exposure-matched BTC.
3. Max drawdown < BTC buy & hold max drawdown.
4. Criterion 2 also holds at 6 bps slippage.
5. At 90 USDT, orders skipped for the exchange minimum are ≤ 10 % of intended orders.

A strategy **passes the holdout** only if all five hold. H2 already failed §9 criterion 1 on validation, so its
holdout result is reported for comparison but cannot turn it into a §9 pass. H3 was the only §9-eligible strategy.

**Not decided here.** Which strategy, if any, controls real money is the owner's decision. A holdout pass is
necessary but not sufficient evidence.

**After opening.** No parameter or rule may be changed on the basis of holdout results. If an implementation
defect is found after this point, it is disclosed, fixed with a regression test, and the corrected rerun is
labelled "holdout re-run after opening", not a clean test.
<!-- H2H3-HOLDOUT-FREEZE:END -->

Frozen-rules SHA-256 (marker block above): `24a9a9cb34f988e84b06db2a8b819bb1eb1e9397f810e33b62ab8eccc9e0e271`.

## 20. Holdout result H2 / H3 and the decline to 42k — [BACKTEST] 2026-12-07 09:46 UTC, after §19 was frozen

The holdout was opened once, logged in `docs/HOLDOUT_LOG.md` (row 1, rules hash `24a9a9cb…`, source
`00c28db1…`). Record: `docs/baselines/h2-h3-holdout-final.json`. **The holdout is now used**: any later
holdout number is a labelled re-run, not a clean test.

### 20.1 Holdout 2025-07-01 → 2026-12-01 (each balance starts in cash)

| Segment | Balance | Strategy | Ending | Net P&L | Net % | Fees | Max DD | Longest underwater | Fills / round trips | Skipped (min order) | Exp-matched |
|---|---|---|---|---|---|---|---|---|---|---|---|
| holdout | 90 | H2 | 86.39 | -3.61 | -4.0% | 1.56 | 25.3% | 474 d (open) | 18 / 9 | 0 | -18.3% |
| holdout | 90 | H3 | 51.15 | -38.85 | -43.2% | 0.12 | 55.3% | 420 d (open) | 6 / 0 | 0 | -43.7% |
| holdout | 90 | BTC B&H | 50.47 | -39.53 | -43.9% | 0.09 | 55.2% | 420 d (open) | 1 / — | 0 |  |
| holdout | 90 | Cash | 90.00 | 0.00 | 0.0% | 0.00 | 0.0% | — | 0 | 0 | |
| holdout | 500 | H2 | 480.27 | -19.73 | -3.9% | 8.75 | 25.3% | 474 d (open) | 18 / 9 | 0 | -18.3% |
| holdout | 500 | H3 | 285.04 | -214.96 | -43.0% | 0.67 | 55.2% | 420 d (open) | 6 / 0 | 0 | -43.4% |
| holdout | 500 | BTC B&H | 278.07 | -221.93 | -44.4% | 0.50 | 55.7% | 420 d (open) | 1 / — | 0 |  |
| holdout | 500 | Cash | 500.00 | 0.00 | 0.0% | 0.00 | 0.0% | — | 0 | 0 | |
| holdout | 1000 | H2 | 960.54 | -39.46 | -3.9% | 17.52 | 25.3% | 474 d (open) | 18 / 9 | 0 | -18.3% |
| holdout | 1000 | H3 | 569.79 | -430.21 | -43.0% | 1.34 | 55.3% | 420 d (open) | 6 / 0 | 0 | -43.4% |
| holdout | 1000 | BTC B&H | 555.65 | -444.35 | -44.4% | 1.00 | 55.7% | 420 d (open) | 1 / — | 0 |  |
| holdout | 1000 | Cash | 1,000.00 | 0.00 | 0.0% | 0.00 | 0.0% | — | 0 | 0 | |
| holdout | 10000 | H2 | 9,608.54 | -391.46 | -3.9% | 175.34 | 25.3% | 474 d (open) | 18 / 9 | 0 | -18.3% |
| holdout | 10000 | H3 | 5,723.38 | -4,276.62 | -42.8% | 13.49 | 55.1% | 420 d (open) | 6 / 0 | 0 | -43.4% |
| holdout | 10000 | BTC B&H | 5,556.54 | -4,443.46 | -44.4% | 10.00 | 55.7% | 420 d (open) | 1 / — | 0 |  |
| holdout | 10000 | Cash | 10,000.00 | 0.00 | 0.0% | 0.00 | 0.0% | — | 0 | 0 | |

**Verdict against §19 (1,000 USDT):**

| Criterion | H2 | H3 |
|---|---|---|
| 1. Net P&L > 0 | ✗ −39.46 USDT (−3.9 %) | ✗ −430.21 USDT (−43.0 %) |
| 2. Beats exposure-matched BTC | ✓ −3.9 % vs −18.3 % | ✓ (barely) −43.0 % vs −43.4 % |
| 3. Max DD < BTC B&H max DD | ✓ 25.3 % vs 55.7 % | ✓ (barely) 55.3 % vs 55.7 % |
| 4. Criterion 2 at 6 bps | ✓ −4.5 % vs −18.3 % | ✓ −43.0 % vs −43.4 % |
| 5. ≤ 10 % skipped at 90 USDT | ✓ 0 skipped | ✓ 0 skipped |
| **Holdout** | **FAIL** (criterion 1) | **FAIL** (criterion 1) |

Reading:
- **H2** did what a trend filter should do in a 56 % bear market: it lost 3.9 % while BTC lost 44 %, with a 25 % drawdown.
  But the criteria demanded an absolute gain, and it did not deliver one.
- **H3** behaved like buy & hold at 97 % average exposure. Volatility only rose late in the decline, and it was
  still 72 % in BTC at the trough.
- Neither strategy passes. Choosing a live strategy, if any, is the owner's call (§19).

### 20.2 After the holdout (2026-12-01 → 2026-12-07 09:00, fully closed bars; not a test)

| Segment | Balance | Strategy | Ending | Net P&L | Net % | Fees | Max DD | Longest underwater | Fills / round trips | Skipped (min order) | Exp-matched |
|---|---|---|---|---|---|---|---|---|---|---|---|
| post-holdout | 90 | H2 | 90.00 | +0.00 | +0.0% | 0.00 | 0.0% | — | 0 / 0 | 0 | +0.0% |
| post-holdout | 90 | H3 | 74.16 | -15.84 | -17.6% | 0.08 | 26.3% | 5 d (open) | 2 / 0 | 0 | -12.5% |
| post-holdout | 90 | BTC B&H | 73.35 | -16.65 | -18.5% | 0.09 | 32.4% | 6 d (open) | 1 / — | 0 |  |
| post-holdout | 90 | Cash | 90.00 | 0.00 | 0.0% | 0.00 | 0.0% | — | 0 | 0 | |
| post-holdout | 500 | H2 | 500.00 | +0.00 | +0.0% | 0.00 | 0.0% | — | 0 / 0 | 0 | +0.0% |
| post-holdout | 500 | H3 | 411.51 | -88.49 | -17.7% | 0.48 | 26.4% | 5 d (open) | 2 / 0 | 0 | -12.5% |
| post-holdout | 500 | BTC B&H | 406.97 | -93.03 | -18.6% | 0.50 | 32.6% | 6 d (open) | 1 / — | 0 |  |
| post-holdout | 500 | Cash | 500.00 | 0.00 | 0.0% | 0.00 | 0.0% | — | 0 | 0 | |
| post-holdout | 1000 | H2 | 1,000.00 | +0.00 | +0.0% | 0.00 | 0.0% | — | 0 / 0 | 0 | +0.0% |
| post-holdout | 1000 | H3 | 823.02 | -176.98 | -17.7% | 0.95 | 26.4% | 5 d (open) | 2 / 0 | 0 | -12.5% |
| post-holdout | 1000 | BTC B&H | 813.94 | -186.06 | -18.6% | 1.00 | 32.6% | 6 d (open) | 1 / — | 0 |  |
| post-holdout | 1000 | Cash | 1,000.00 | 0.00 | 0.0% | 0.00 | 0.0% | — | 0 | 0 | |
| post-holdout | 10000 | H2 | 10,000.00 | +0.00 | +0.0% | 0.00 | 0.0% | — | 0 / 0 | 0 | +0.0% |
| post-holdout | 10000 | H3 | 8,229.56 | -1,770.44 | -17.7% | 9.54 | 26.4% | 5 d (open) | 2 / 0 | 0 | -12.5% |
| post-holdout | 10000 | BTC B&H | 8,138.45 | -1,861.55 | -18.6% | 10.00 | 32.6% | 6 d (open) | 1 / — | 0 |  |
| post-holdout | 10000 | Cash | 10,000.00 | 0.00 | 0.0% | 0.00 | 0.0% | — | 0 | 0 | |

### 20.3 Full continuous run 2017-12-01 → 2026-12-07 09:00 (includes the opened holdout)

| Balance | H2 ending (net %, max DD) | H3 ending (net %, max DD) | BTC B&H ending (net %, max DD) | Exp-matched H2 / H3 |
|---|---|---|---|---|
| 90 | 2,116.55 (+2,252 %, 56.5 %) | 364.63 (+305 %, 74.3 %) | 443.62 (+393 %, 83.9 %) | +298 % / +417 % |
| 500 | 11,762.99 (+2,253 %, 56.5 %) | 2,113.90 (+323 %, 74.4 %) | 2,465.82 (+393 %, 83.9 %) | +297 % / +417 % |
| 1000 | 23,527.82 (+2,253 %, 56.5 %) | 4,226.47 (+323 %, 74.4 %) | 4,931.63 (+393 %, 83.9 %) | +297 % / +417 % |
| 10000 | 235,288.62 (+2,253 %, 56.5 %) | 42,267.63 (+323 %, 74.4 %) | 49,318.63 (+393 %, 83.9 %) | +297 % / +417 % |

Calendar years 2025 and 2026 at 1,000 USDT (slices of the continuous run): 2025: H2 +4.2 % (DD 18.5 %), H3 -4.5 % (DD 34.8 %), BTC -6.3 % (DD 34.8 %); 2026 to 2026-12-07: H2 +0.7 % (DD 13.9 %), H3 -42.3 % (DD 53.5 %), BTC -44.6 % (DD 57.7 %).

### 20.4 The decline to 42k: verified from Binance spot 1h bars

| Point | Bar (UTC open) | Price |
|---|---|---|
| All-time high | 2025-10-06 18:00 | high 126,199.63 (close 126,011.18) |
| Recent swing high | 2026-09-21 20:00 | high 87,395.67 |
| First hourly low ≤ 42,000 | 2026-12-04 23:00 | low 42,000.00 |
| Trough | 2026-12-05 13:00 | low **40,832.87** (close 42,256.06) |
| Latest closed bar | 2026-12-07 08:00 | close 48,578.07 |

So BTC did trade at 42k: −67.6 % from the all-time high, and −53.3 % from the September high. The fastest leg
came right after the holdout: daily closes went 58,935 (12-02) → 52,853 (12-03) → 45,500 (12-04) → 43,079 (12-05).

**Historical replay** (backtest rules, continuous since 2017-12-01, 1,000 USDT; `docs/baselines/decline-replay-1000.json`, 90 USDT in `-90.json`):

| | H2 | H3 | BTC |
|---|---|---|---|
| Held before the decline (Sep–Oct 2026) | 100 % BTC (close > 100-day SMA ≈ 69–76k) | 100 % BTC (30-day vol 31–41 % → target capped at 100 %) | |
| Trades | **SELL all 0.30961 BTC at 76,065.18 on 2026-11-06 00:00** (11-05 close 75.9k < SMA 77.2k); fee 23.55 USDT | SELL 0.00863 BTC at 60,439.86 on 11-26 (vol 57 % → target 87 %); SELL 0.01132 BTC at 52,837.30 on 12-04 (vol 66 % → target 75 %) | |
| Held at the trough (12-05) | 0 % BTC (cash since 11-06) | ~71 % BTC | 100 % |
| Sept high → trough | −12.1 % (max DD 13.1 %) | −47.4 % (max DD 48.6 %) | −53.3 % |
| ATH → trough | −9.5 % (max DD 18.1 %) | −63.2 % (max DD 63.9 %) | −67.6 % |
| Trough → 12-07 09:00 | 0.0 % (cash) | +11.2 % | +19.0 % |

**What the running paper bot actually recorded**, which is not the same thing:
- The paper portfolios H2 (#21) and H3 (#22) started on 2026-12-03 at 13:56 UTC with 10,000 USDT. Their only
  decision before the outage was on the 13:00 bar, a provisional STAY_CASH (H3's note: "target 79.5 % … would
  rebalance if the day closed here").
- **The engine was not running from about 2026-12-03 15:00 to 2026-12-07 08:23 UTC** (no equity snapshots and no
  decisions in that span).
- On restart it recorded only the 07:00 bar as MISSED. It did **not** record the 88 hours or the four daily
  closes (12-04 to 12-07 00:00) in between.
- Paper H2 is in cash, which matches the replay. Paper H3 is in **cash, while its rule targets about 64 %**. It
  avoided the drop only because it was offline, and it will not move until the next 00:00 UTC close.
- This restart behaviour is treated as a defect in §21.

## 21. Phase 2 audit: H2 / H3 and the shared backtest / paper paths — 2026-12-07, after the holdout was opened

### 21.1 Scope and method

Code inspected: `strategy/daily.ts` (H2, H3), `backtest/backtest.ts`, `engine/fill-model.ts`, `engine/engine.service.ts`
(paper decision, risk gate, fill, restart), `market/history.ts` + `market-data.service.ts` (candle ingestion).

**Independent recomputation.** `tools/audit_independent.py` re-implements H2/H3 from the §9 text. It reads raw candles
via `psql`, not through the TypeScript loaders, and compares against `docs/baselines/audit-engine.json`: the
TypeScript strategy output, the 1,000 USDT continuous replay's account snapshot just before each decision, the
shared planner's order, and the backtest's actual fill. The dates cover:
- a trend reversal up (2026-08-19, H2 entry) and down (2026-11-05, H2 exit);
- two volatility spikes (2026-12-03 and the 2020-03-12 crash, H3 sells);
- a missed daily close (2018-02-08 bar absent, and 2018-02-09 with incomplete inputs).

| Strategy | Daily close | Independent inputs | Independent signal → target | Engine signal → target | Independent order | Engine order / backtest fill | Match |
|---|---|---|---|---|---|---|---|
| trend_sma100d@1 | 2026-08-19 | close 69,334.79 vs SMA 66,296.98 | ENTER → 100 % BTC | ENTER (SMA 66,296.98) | BUY 0.30992 @ 69,355.58 | BUY 0.30992 @ 69,355.58 | ✓ |
| trend_sma100d@1 | 2026-11-05 | close 76,088.01 vs SMA 76,997.10 | EXIT → 0 % BTC | EXIT (SMA 76,997.10) | SELL 0.30961 @ 76,065.18 | SELL 0.30961 @ 76,065.18 | ✓ |
| trend_sma100d@1 | 2026-12-03 | close 52,853.16 vs SMA 76,312.80 | NONE → 0 % BTC | NONE (SMA 76,312.80) | — | — | ✓ |
| trend_sma100d@1 | 2020-03-12 | close 4,800.00 vs SMA 8,403.65 | NONE → 0 % BTC | NONE (SMA 8,403.65) | — | — | ✓ |
| trend_sma100d@1 | 2018-02-08 | 23:00 bar missing in Binance data | no decision | no decision | — | — | ✓ |
| trend_sma100d@1 | 2018-02-09 | invalid (1 closes missing) | no trade | SKIP | — | — | ✓ |
| voltarget_50@1 | 2026-08-19 | σ=28.57 %, current 100.0 % | NONE → 100.00 % | NONE (100.00 %) | — | — | ✓ |
| voltarget_50@1 | 2026-11-05 | σ=35.18 %, current 100.0 % | NONE → 100.00 % | NONE (100.00 %) | — | — | ✓ |
| voltarget_50@1 | 2026-12-03 | σ=66.32 %, current 88.5 % | REBALANCE → 75.39 % | REBALANCE (75.39 %) | SELL 0.01132 @ 52,837.30 | SELL 0.01132 @ 52,837.30 | ✓ |
| voltarget_50@1 | 2020-03-12 | σ=113.26 %, current 89.3 % | REBALANCE → 44.15 % | REBALANCE (44.15 %) | SELL 0.06994 @ 4,798.57 | SELL 0.06994 @ 4,798.57 | ✓ |
| voltarget_50@1 | 2018-02-08 | 23:00 bar missing in Binance data | no decision | no decision | — | — | ✓ |
| voltarget_50@1 | 2018-02-09 | invalid (686 returns of 720) | no trade | SKIP | — | — | ✓ |

ALL MATCH

Every input, signal, target share, order side, quantity and fill price matches to floating-point precision.

### 21.2 Checklist

| Area | Finding |
|---|---|
| Future-data leakage | None. Decisions use bars up to and including the decision bar; fills use the *next* bar's open. The SMA includes today's close only at that day's close. Realized vol uses 720 returns ending at the decision bar. |
| Incomplete candles | Only bars whose close time has passed are stored (`history.ts`: `openTime ≤ floorHour(now) − 1h`); revisions are upserted. The engine decides ≥ 30 s after the close. |
| UTC boundaries | Daily close = bar opening 23:00 UTC (`(openTime + 1h) % 86,400,000 = 0`); pure epoch-ms arithmetic, no local time. |
| Indicator warm-up | H2 requires all 100 daily closes, H3 ≥ 700 of 720 returns, else SKIP/HOLD (§18.2 lists the 2018 days affected). |
| Execution timing | Backtest: next 1h open + 3 bps. Paper: live book ~30 s after the close + 1 bps. Both use the same decision bar. |
| Fees | 10 bps taker, in BTC on buys (received BTC × 0.999) and in USDT on sells, as on Binance spot without BNB. |
| Rounding / minimum | Quantity floored to 0.00001 BTC; orders < 5 USDT notional are not sent and are counted (backtest) or rejected with a reason (paper). |
| Stale prices | Paper blocks orders on a book older than 15 s or a spread > 5 bps; equity is never marked to a stale book. |
| Restart | **Defect D1, fixed** (below). |
| Backtest ↔ paper sizing | Two copies of the sizing rule existed. They agreed at `MAX_EXPOSURE = 1`; the paper ENTER valued equity at the mid instead of the close, which differs only when `MAX_EXPOSURE < 1`. Both now call one function, `engine/planner.ts` `planSpotOrder()`. The backtest output is unchanged (§21.4). |
| Missing next bar (backtest) | If the bar after a decision is missing, the backtest drops that decision (`GAP`). This never happens after a daily-close bar in the data, so it has no effect on any result. Documented, not changed. |
| Paper-only risk gates | Paper/live block **buys** on a daily loss ≥ 5 %, a wide spread, a stale book or the emergency stop. The backtest has none of these, so a paper buy can be blocked where the backtest bought. This is intentional, and every block is recorded with its reason. |

### 21.3 Defect D1: restart lost daily closes and left them unrecorded (confirmed, fixed)

- **What happened.** The paper engine was down from 2026-12-03 ~15:00 to 2026-12-07 08:23 UTC. On restart it recorded
  only the newest bar as MISSED. It did not record the 88 hours in between (4 daily closes), and a daily strategy
  could not act until the next 00:00 UTC close: up to 24 h with a stale allocation. Paper H3 stayed at 0 % BTC
  while its rule targeted 64.7 %. In live execution this would have left a real account away from target.
  - Cause: `tick()` only looked at the latest bar, and `decide()` evaluates daily strategies only on the daily-close
    bar.
- **Classification.** An implementation defect in the paper engine's restart path. Strategy rules are unchanged:
  the catch-up uses the same rule on the same daily close and only executes later, at the then-current price.
  - The backtest path is not affected, so **no holdout number changes**. It was found after the holdout was opened
    and is disclosed here.
- **Fix.**
  1. Every undecided bar is recorded as `MISSED`, one row per bar with an interval summary and a `missed_interval`
     event. This happens both while running and at boot, for holes left by earlier outages.
  2. A strategy with `cadence: 'daily'` (H2, H3, H5, H6) whose latest daily close has no acted-on decision
     evaluates that close **once**, at the next on-time bar. The signal comes from the daily close; account, sizing
     and fill are at the current price. This is recorded as `inputs.catchUpFor`, so it never repeats, and no stale
     trade is replayed at an old price.
- **Regression test.** `src/verify/daily-catchup-scenario.ts` runs the real engine and schema in a scratch database
  with the real candles and replays the exact outage. It asserts:
  - 89 MISSED rows per portfolio, with no duplicates after a second restart;
  - exactly one catch-up, on the 08:00 bar, for the 12-07 00:00 close;
  - H2 stays in cash (46,429 < SMA 75,292);
  - H3 buys to 64.7 % at the current ask.
  Result: `DAILY CATCH-UP SCENARIO OK`.
- **Before / after on the running paper bot.** Before: 1 MISSED row and H3 at 0 % BTC. After the restart on the fixed
  code at 09:59 UTC: 90 MISSED rows per portfolio (12-03 14:00 → 12-07 07:00 bars), and the catch-up at the next
  on-time bar (see §21.5).

### 21.4 Regression evidence for the refactor

- `long-history.js baseline` still reproduces 18,551.98 / 14,058.02 / 13,673.12 / 16,947.39.
- The full pre-holdout JSON (4 balances × continuous / calendar years / rolling windows / dev / validation) re-ran
  byte-identical except timestamps and fingerprints.
- H5/H6 at 90 USDT still give 122.00 / 102.09 / 56.94 / 89.52 (§17).
- Unit tests pass.

### 21.5 D1 on the running paper bot (after the fix)

The first on-time decision after the restart (09:00 bar, decided 10:00:33 UTC) carried `inputs.catchUpFor =
2026-12-06T23:00Z`:
- H2 (portfolio 21): STAY_CASH, "No trend: daily close 46,429 vs 100d SMA 75,292 (−38.33 %)".
- H3 (portfolio 22): BUY 0.13448 BTC at 48,121.50 (ask 48,116.69 + 1 bps), 6,471.38 USDT, fee 6.47 USDT, which takes
  the portfolio to the 64.7 % target of the 12-07 daily close.

The bot was offline during the decline, so it has no paper decisions from 12-03 15:00 to 12-07 08:00. Those hours are
recorded as MISSED and were not replayed as trades.

### 21.6 Defect D2: H2 crashed when given less history than its SMA window (confirmed, fixed)

`findBar` in `strategy/daily.ts` read `bars[-1]` when the requested day was earlier than the first bar. With fewer than
100 days of bars, H2 threw a TypeError instead of returning SKIP ("50/100 daily closes"). The backtest and the paper
engine always load ≥ 2,600 h, so no reported result was affected. The live layer, which evaluates the same function on
whatever history the candle table has, would have stopped.
- Regression test: `test/daily.test.ts` › "D2 regression" (failed before the fix with the TypeError, passes after).
- Fix: one guard (`if (i < 0) return null`). The rule is unchanged: a missing daily close means no entry, as the
  pre-registered H2 says. This is not a strategy change, so there is no new version.
- Before/after: the baseline still reproduces to the cent; the pre-holdout JSON is identical. The holdout re-run is
  labelled "re-run #1" in `docs/HOLDOUT_LOG.md` and gives identical holdout results
  (`docs/baselines/h2-h3-holdout-rerun-1.json`).
- Disclosure: D1 and D2 were both found **after** the holdout was opened. Neither changes any backtest or holdout
  number. D1 changed paper behaviour after an outage only.

## 22. Live execution layer (Binance Spot) — 2026-12-07

Design, deposit rules, recovery and the connection steps are in `docs/LIVE.md`. Only H2 (`trend_sma100d@1`) and H3
(`voltarget_50@1`) can be assigned to a live account. Neither passed the holdout (§20), so connecting real money is a
decision for the account owner, not a research conclusion. Futures stay paper/research only.

Verified without any real order:
- `test/live.test.ts`: the HMAC signature matches the official docs' test vector; step/tick formatting and filters;
  the planner cases; and the target functions use the same frozen `evaluate()` as the backtest.
- `src/verify/live-scenario.ts` runs the real LiveEngine, schema and strategies against a simulated Binance account
  on real candles: zero start, a 4 USDT deposit (below the minimum), a top-up, an outage, a BTC deposit, USDC
  conversion, a partial fill, an order accepted with the acknowledgment lost plus a restart, a request lost before
  acceptance, and pause/resume. The invariants hold: the ledger equals the exchange balances, each deposit is
  counted once, no client order id is sent twice, and every fee is valued in USDT.
- Public, unauthenticated checks against the testnet and production REST APIs: time, exchangeInfo filters
  (BTCUSDT, BTCUSDC, USDCUSDT) and book tickers. The simulator uses these exact filters.
- Not verified (needs keys, none were requested): signed testnet calls, Binance's real partial-fill/timeout behaviour,
  `apiRestrictions`, and production commission rates.

Found while building it (live code only; nothing affected research results): fees paid in a quote asset other than
USDT (e.g. the BTCUSDC conversion) were stored without a USDT value, so they were missing from the fee total. Fixed:
every fee asset is now priced by its `<asset>USDT` mid, and the scenario asserts there is no unvalued fee.
