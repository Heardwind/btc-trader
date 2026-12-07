import { Pool } from 'pg';
import { config } from '../config';
import { loadCandles, toMap } from '../db/candles';
import { migrate } from '../db/migrate';
import { makeSmaTrend, makeVolTarget } from '../strategy/daily';
import { makeDonchianEnsemble } from '../strategy/ensemble';
import { makeLowCloseReversion } from '../strategy/extremes';
import { LadderDef, makeLadder } from '../strategy/ladder';
import { H4_BASE, H5_PARAMS, LADDERS, STRATEGIES } from '../strategy/registry';
import { runLadderBacktest } from './ladder-backtest';
import { StrategyDef } from '../strategy/types';
import { writeFileSync } from 'fs';

import { BacktestResult, runBacktest } from './backtest';
import { HOUR_MS } from '../strategy/types';
import { PERIODS } from './periods';

export { PERIODS } from './periods';

/** Pre-registered robustness scans (docs/RESEARCH.md §9). Reported, never used to pick parameters. */
const SENSITIVITY: { base: string; variant: string; s: StrategyDef }[] = [
  ...[50, 75, 150, 200].map((d) => ({ base: 'trend_sma100d@1', variant: `sma=${d}d`, s: makeSmaTrend(`trend_sma${d}d@sens`, `SMA ${d}d`, 0, 'sensitivity', { smaDays: d }) })),
  ...[0.3, 0.4, 0.6, 0.7].map((v) => ({ base: 'voltarget_50@1', variant: `target=${v * 100}%`, s: makeVolTarget(`voltarget_${v * 100}@sens`, `Vol ${v * 100}%`, 0, 'sensitivity', { targetVol: v, volDays: 30, band: 0.1, maxExposure: 1 }) })),
  // §16 (pre-registered): H5 target vol 20/30 %, rebalance threshold 10/30 %; H6 channel 5/20 days.
  ...[0.2, 0.3].map((v) => ({ base: 'donchian_ens25@1', variant: `targetVol=${v * 100}%`, s: makeDonchianEnsemble(`donchian_v${v * 100}@sens`, `H5 vol ${v * 100}%`, 0, 'sensitivity', { ...H5_PARAMS, targetVol: v }) })),
  ...[0.1, 0.3].map((t) => ({ base: 'donchian_ens25@1', variant: `threshold=${t * 100}%`, s: makeDonchianEnsemble(`donchian_t${t * 100}@sens`, `H5 thr ${t * 100}%`, 0, 'sensitivity', { ...H5_PARAMS, rebalanceThreshold: t }) })),
  ...[5, 20].map((d) => ({ base: 'lowclose10_1d@1', variant: `days=${d}`, s: makeLowCloseReversion(`lowclose${d}@sens`, `H6 ${d}d`, 0, 'sensitivity', { days: d }) })),
];

const CAPITALS = config.spotBacktestCapitals;
const PRIMARY_CAPITAL = CAPITALS[0];

function avgWinLoss(r: BacktestResult) {
  const w = r.trades.filter((t) => t.netPnl > 0).map((t) => t.returnPct * 100);
  const l = r.trades.filter((t) => t.netPnl <= 0).map((t) => -t.returnPct * 100);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  return { winRatePct: r.trades.length ? (w.length / r.trades.length) * 100 : 0, avgWinPct: avg(w), avgLossPct: avg(l) };
}

async function robustness() {
  const pool = new Pool({ connectionString: config.databaseUrl });
  await migrate(pool);
  const bars = await loadCandles(pool, 'binance', 'BTCUSDT', Date.UTC(2020, 0, 1), Date.now());
  const none = new Map();
  const filter = process.env.STRATEGY_FILTER;
  const base = STRATEGIES.filter((s) => !filter || s.id.includes(filter));
  const sens = SENSITIVITY.filter((x) => !filter || x.base.includes(filter));
  const rows: Record<string, unknown>[] = [];
  const store = async (capital: number, kind: string, variant: string, sid: string, period: string, start: number, end: number, slip: number, r: BacktestResult) => {
    await pool.query(
      `INSERT INTO backtest_runs (strategy_id, period, start_time, end_time, cost_model, metrics, equity, trades, kind, variant, capital) VALUES ($1,$2,$3,$4,$5,$6,$7,'[]',$8,$9,$10)`,
      [sid, period, new Date(start), new Date(end), JSON.stringify({ feeBps: config.feeBps, slippageBps: slip, fill: 'next 1h open +/- slippage' }), JSON.stringify({ ...r.metrics, benchmarks: r.benchmarks, counts: r.counts }), '[]', kind, variant, capital],
    );
    const m = r.metrics;
    rows.push({ capital, kind, strategy: sid, variant, period, end: m.endEquity.toFixed(2), net: `${(m.netReturn * 100).toFixed(1)}%`, maxDD: `${(m.maxDrawdown * 100).toFixed(1)}%`, expMatched: `${((r.benchmarks.exposureMatched ?? 0) * 100).toFixed(1)}%`, beatsEM: m.netReturn > (r.benchmarks.exposureMatched ?? Infinity), exposure: `${((m.avgExposure ?? 0) * 100).toFixed(0)}%`, fills: m.fills, trades: m.closedTrades, minSkips: r.counts.SKIP_MIN_ORDER ?? 0 });
  };
  for (const capital of CAPITALS) {
    for (const period of ['dev', 'validation'] as const) {
      const [start, end] = PERIODS[period];
      const run = (s: StrategyDef, slip: number) => runBacktest(s, bars, none, none, { startTime: start, endTime: end, capital, feeBps: config.feeBps, slippageBps: slip, maxExposure: 1 });
      for (const s of base) await store(capital, 'stress', `slippage=${config.backtestSlippageBps * 2}bps`, s.id, period, start, end, config.backtestSlippageBps * 2, run(s, config.backtestSlippageBps * 2));
      for (const x of sens) await store(capital, 'sensitivity', x.variant, x.base, period, start, end, config.backtestSlippageBps, run(x.s, config.backtestSlippageBps));
    }
  }
  console.table(rows);

  // Inputs for the backtest-expert evaluator: dev + validation combined (2022-01 .. 2025-07, 3.5 years), primary capital.
  const [start] = PERIODS.dev;
  const [, end] = PERIODS.validation;
  const evalInputs: Record<string, unknown> = {};
  for (const s of base) {
    const r = runBacktest(s, bars, none, none, { startTime: start, endTime: end, capital: PRIMARY_CAPITAL, feeBps: config.feeBps, slippageBps: config.backtestSlippageBps, maxExposure: 1 });
    evalInputs[s.id] = { capital: PRIMARY_CAPITAL, totalTrades: r.metrics.closedTrades, fills: r.metrics.fills, ...avgWinLoss(r), maxDrawdownPct: r.metrics.maxDrawdown * 100, years: (end - start) / (365.25 * 86_400_000), netReturnPct: r.metrics.netReturn * 100 };
  }
  const out = process.env.EVAL_INPUTS ?? 'backtest-eval-inputs.json';
  writeFileSync(out, JSON.stringify(evalInputs, null, 2));
  console.log(`evaluator inputs -> ${out}`);
  console.log(evalInputs);
  await pool.end();
}

/**
 * Daily return series (00:00 UTC marks) for the residual-edge-analyzer skill: strategy vs BTC, one CSV per strategy
 * and period at the primary capital. Usage: `pnpm backtest export-returns <outDir>`.
 */
async function exportReturns(outDir: string) {
  const pool = new Pool({ connectionString: config.databaseUrl });
  const bars = await loadCandles(pool, 'binance', 'BTCUSDT', Date.UTC(2020, 0, 1), Date.now());
  const close = new Map(bars.map((b) => [b.openTime + HOUR_MS, b.close]));
  const none = new Map();
  const filter = process.env.STRATEGY_FILTER;
  for (const s of STRATEGIES.filter((x) => !filter || x.id.includes(filter))) {
    for (const period of ['dev', 'validation'] as const) {
      const [start, end] = PERIODS[period];
      const r = runBacktest(s, bars, none, none, { startTime: start, endTime: end, capital: PRIMARY_CAPITAL, feeBps: config.feeBps, slippageBps: config.backtestSlippageBps, maxExposure: 1 });
      const daily = r.points.filter((p) => p.ts % 86_400_000 === 0);
      const lines = ['date,strategy_return,btc_return'];
      for (let i = 1; i < daily.length; i++) {
        const b0 = close.get(daily[i - 1].ts);
        const b1 = close.get(daily[i].ts);
        if (b0 === undefined || b1 === undefined) continue;
        lines.push(`${new Date(daily[i].ts - 86_400_000).toISOString().slice(0, 10)},${daily[i].equity / daily[i - 1].equity - 1},${b1 / b0 - 1}`);
      }
      const f = `${outDir}/${s.id.replace('@', '_')}_${period}.csv`;
      writeFileSync(f, lines.join('\n') + '\n');
      console.log(`${f}: ${lines.length - 1} days`);
    }
  }
  await pool.end();
}

async function main() {
  if (process.argv[2] === 'robustness') return robustness();
  if (process.argv[2] === 'robustness-h4') return robustnessH4();
  if (process.argv[2] === 'export-returns') return exportReturns(process.argv[3] ?? '.');
  const periods = (process.argv[2] ?? 'dev,validation').split(',') as (keyof typeof PERIODS)[];
  if (periods.includes('holdout') && process.env.ALLOW_HOLDOUT !== '1') {
    throw new Error('The holdout period is reserved. Set ALLOW_HOLDOUT=1 only for the final, pre-committed evaluation.');
  }
  const pool = new Pool({ connectionString: config.databaseUrl });
  await migrate(pool);
  // Load everything stored (Binance warm-up starts 2021-05) so long-lookback strategies are fully primed at period start.
  const all = [Date.UTC(2020, 0, 1), Date.now()];
  const [bars, cb, prem] = await Promise.all([
    loadCandles(pool, 'binance', 'BTCUSDT', all[0], all[1]),
    loadCandles(pool, 'coinbase', 'BTC-USD', all[0], all[1]),
    loadCandles(pool, 'binance_um_premium', 'BTCUSDT', all[0], all[1]),
  ]);
  const coinbase = toMap(cb);
  const premium = toMap(prem);
  const cost = { feeBps: config.feeBps, slippageBps: config.backtestSlippageBps, fill: 'next 1h open +/- slippage', exits: 'hourly close only' };
  const rows: Record<string, unknown>[] = [];

  // STRATEGY_FILTER=ladder_ runs only matching ids (others keep their stored runs).
  const filter = process.env.STRATEGY_FILTER;
  const singles = STRATEGIES.filter((s) => !filter || s.id.includes(filter));
  const ladders = LADDERS.filter((s) => !filter || s.id.includes(filter));
  const ladderRows: Record<string, unknown>[] = [];
  for (const capital of CAPITALS)
  for (const period of periods) {
    const [start, end] = PERIODS[period];
    for (const s of ladders) {
      const opts = { startTime: start, endTime: end, capital, feeBps: config.feeBps, slippageBps: config.backtestSlippageBps, maxExposure: config.risk.maxExposure };
      const r = runLadderBacktest(s, bars, opts);
      const m = r.metrics;
      const L = m.ladder;
      const equity = r.points.filter((_, i) => i % 6 === 0 || i === r.points.length - 1).map((p) => [p.ts, Math.round(p.equity * 100) / 100]);
      await pool.query(
        `INSERT INTO backtest_runs (strategy_id, period, start_time, end_time, cost_model, metrics, equity, trades, kind, capital) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'primary',$9)`,
        [s.id, period, new Date(start), new Date(end), JSON.stringify({ ...cost, ladder: 'decide at hourly close, fill next open; highs/lows unused' }), JSON.stringify({ ...m, benchmarks: r.benchmarks, counts: r.counts }), JSON.stringify(equity), JSON.stringify(r.lots), capital],
      );
      ladderRows.push({
        capital,
        period,
        strategy: s.id,
        end: m.endEquity.toFixed(2),
        net: `${(m.netReturn * 100).toFixed(2)}%`,
        realized: L.realizedPnl.toFixed(2),
        unrealized: L.unrealizedPnl.toFixed(2),
        dust: L.dustValue.toFixed(2),
        maxDD: `${(m.maxDrawdown * 100).toFixed(1)}%`,
        fees: m.fees.toFixed(2),
        closed: L.closedLots,
        open: L.openLots,
        avgHoldH: L.avgHoldHoursClosed?.toFixed(1),
        medHoldH: L.medianHoldHoursClosed?.toFixed(1),
        oldestOpenH: L.oldestOpenAgeHours?.toFixed(0) ?? '-',
        peak: L.peakDeployedUsdt.toFixed(0),
        avgDeployed: L.avgDeployedUsdt.toFixed(0),
        exposure: `${((m.avgExposure ?? 0) * 100).toFixed(1)}%`,
        expMatched: `${((r.benchmarks.exposureMatched ?? 0) * 100).toFixed(2)}%`,
        exits: JSON.stringify(L.exitsByTarget),
        skips: r.counts.SKIP ?? 0,
        minSkips: r.counts.SKIP_MIN_ORDER ?? 0,
      });
    }
    for (const s of singles) {
      const r = runBacktest(s, bars, coinbase, premium, { startTime: start, endTime: end, capital, feeBps: config.feeBps, slippageBps: config.backtestSlippageBps, maxExposure: 1 });
      const m = r.metrics;
      const equity = r.points.filter((_, i) => i % 6 === 0 || i === r.points.length - 1).map((p) => [p.ts, Math.round(p.equity * 100) / 100]);
      await pool.query(
        `INSERT INTO backtest_runs (strategy_id, period, start_time, end_time, cost_model, metrics, equity, trades, kind, capital) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'primary',$9)`,
        [s.id, period, new Date(start), new Date(end), JSON.stringify(cost), JSON.stringify({ ...m, benchmarks: r.benchmarks, counts: r.counts }), JSON.stringify(equity), JSON.stringify(r.trades), capital],
      );
      rows.push({
        capital,
        period,
        strategy: s.id,
        net: `${(m.netReturn * 100).toFixed(1)}%`,
        maxDD: `${(m.maxDrawdown * 100).toFixed(1)}%`,
        sharpe: m.sharpe?.toFixed(2),
        exposure: `${((m.avgExposure ?? 0) * 100).toFixed(0)}%`,
        end: m.endEquity.toFixed(2),
        fills: m.fills,
        trades: m.closedTrades,
        win: m.winRate === null ? '-' : `${(m.winRate * 100).toFixed(0)}%`,
        avgTrade: m.avgTradeReturn === null ? '-' : `${(m.avgTradeReturn * 100).toFixed(2)}%`,
        fees: m.fees.toFixed(2),
        turnover: m.turnover?.toFixed(1),
        'B&H': `${(r.benchmarks.buyHold * 100).toFixed(1)}%`,
        'B&H DD': `${(r.benchmarks.buyHoldMaxDrawdown * 100).toFixed(1)}%`,
        'expMatched': r.benchmarks.exposureMatched === null ? '-' : `${(r.benchmarks.exposureMatched * 100).toFixed(1)}%`,
        skips: r.counts.SKIP ?? 0,
        minSkips: r.counts.SKIP_MIN_ORDER ?? 0,
      });
    }
    if (capital !== PRIMARY_CAPITAL) continue;
    // Stability: per-half-year net returns for each strategy.
    const halves: Record<string, Record<string, string>> = {};
    for (const s of [...singles, ...ladders]) {
      for (let t = start; t < end; ) {
        const d = new Date(t);
        const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 6, 1);
        const o = { startTime: t, endTime: Math.min(next, end), capital, feeBps: config.feeBps, slippageBps: config.backtestSlippageBps, maxExposure: 1 };
        const r = 'kind' in s ? runLadderBacktest(s, bars, o) : runBacktest(s, bars, coinbase, premium, o);
        const label = `${d.getUTCFullYear()}H${d.getUTCMonth() < 6 ? 1 : 2}`;
        halves[s.id] ??= {};
        halves[s.id][label] = `${(r.metrics.netReturn * 100).toFixed(1)}%`;
        halves['BTC buy&hold'] ??= {};
        halves['BTC buy&hold'][label] = `${(r.benchmarks.buyHold * 100).toFixed(1)}%`;
        t = next;
      }
    }
    console.log(`\n=== ${period}: half-year net returns ===`);
    console.table(halves);
  }
  console.log('\n=== Summary (costs: fee %s bps/side, slippage %s bps/side, fills at next bar open) ===', config.feeBps, config.backtestSlippageBps);
  console.table(rows);
  if (ladderRows.length) {
    console.log('\n=== H4 lot ladders (realized + unrealized + dust = net P&L; open lots at the last close) ===');
    console.table(ladderRows);
  }
  await pool.end();
}

/** H4 robustness (docs/RESEARCH.md §11): 2x slippage and the pre-registered sensitivity runs. Reported, not used to choose. */
async function robustnessH4() {
  const pool = new Pool({ connectionString: config.databaseUrl });
  await migrate(pool);
  const bars = await loadCandles(pool, 'binance', 'BTCUSDT', Date.UTC(2021, 0, 1), Date.now());
  const [A, B] = LADDERS;
  const agingB = B.ladder.aging;
  const variants: { variant: string; a: LadderDef; b: LadderDef; slip?: number }[] = [
    { variant: 'baseline', a: A, b: B },
    { variant: `slippage=${config.backtestSlippageBps * 2}bps`, a: A, b: B, slip: config.backtestSlippageBps * 2 },
    ...[0.016, 0.024].map((t) => ({ variant: `target=${(t * 100).toFixed(1)}%`, a: makeLadder('a@sens', 'a', 0, '', { ...H4_BASE, target: t, aging: [] }), b: makeLadder('b@sens', 'b', 0, '', { ...H4_BASE, target: t, aging: agingB }) })),
    ...[0.02, 0.04].map((sp) => ({ variant: `spacing=${sp * 100}%`, a: makeLadder('a@sens', 'a', 0, '', { ...H4_BASE, spacing: sp, aging: [] }), b: makeLadder('b@sens', 'b', 0, '', { ...H4_BASE, spacing: sp, aging: agingB }) })),
    ...[[12, 36], [48, 144]].map(([h1, h2]) => ({ variant: `aging=${h1}h/${h2}h`, a: A, b: makeLadder('b@sens', 'b', 0, '', { ...H4_BASE, aging: [{ afterHours: h1, target: 0.01 }, { afterHours: h2, target: 0 }] }) })),
  ];
  const rows: Record<string, unknown>[] = [];
  for (const capital of CAPITALS)
  for (const period of ['dev', 'validation'] as const) {
    const [start, end] = PERIODS[period];
    for (const v of variants) {
      const slip = v.slip ?? config.backtestSlippageBps;
      const o = { startTime: start, endTime: end, capital, feeBps: config.feeBps, slippageBps: slip, maxExposure: 1 };
      const ra = runLadderBacktest(v.a, bars, o);
      const rb = runLadderBacktest(v.b, bars, o);
      if (v.variant !== 'baseline') {
        const kind = v.slip ? 'stress' : 'sensitivity';
        for (const [sid, r] of [['ladder_fixed2@1', ra], ['ladder_aging@1', rb]] as const) {
          await pool.query(
            `INSERT INTO backtest_runs (strategy_id, period, start_time, end_time, cost_model, metrics, equity, trades, kind, variant, capital) VALUES ($1,$2,$3,$4,$5,$6,'[]','[]',$7,$8,$9)`,
            [sid, period, new Date(start), new Date(end), JSON.stringify({ feeBps: config.feeBps, slippageBps: slip }), JSON.stringify({ ...r.metrics, benchmarks: r.benchmarks, counts: r.counts }), kind, v.variant, capital],
          );
        }
      }
      const L = (r: typeof ra) => r.metrics.ladder;
      rows.push({
        capital,
        period,
        variant: v.variant,
        'A net': `${(ra.metrics.netReturn * 100).toFixed(2)}%`,
        'B net': `${(rb.metrics.netReturn * 100).toFixed(2)}%`,
        'B-A USDT': (rb.metrics.endEquity - ra.metrics.endEquity).toFixed(2),
        'A hold h': L(ra).avgHoldHoursClosed?.toFixed(1),
        'B hold h': L(rb).avgHoldHoursClosed?.toFixed(1),
        'A closed/open': `${L(ra).closedLots}/${L(ra).openLots}`,
        'B closed/open': `${L(rb).closedLots}/${L(rb).openLots}`,
        'A expM': `${((ra.benchmarks.exposureMatched ?? 0) * 100).toFixed(2)}%`,
        'B expM': `${((rb.benchmarks.exposureMatched ?? 0) * 100).toFixed(2)}%`,
      });
    }
  }
  console.table(rows);

  // backtest-expert evaluator inputs: dev + validation combined, closed lots as trades.
  const [start] = PERIODS.dev;
  const [, end] = PERIODS.validation;
  const evalInputs: Record<string, unknown> = {};
  for (const s of [A, B]) {
    const r = runLadderBacktest(s, bars, { startTime: start, endTime: end, capital: 10_000, feeBps: config.feeBps, slippageBps: config.backtestSlippageBps, maxExposure: 1 });
    const w = r.trades.filter((t) => t.netPnl > 0).map((t) => t.returnPct * 100);
    const l = r.trades.filter((t) => t.netPnl <= 0).map((t) => -t.returnPct * 100);
    const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    evalInputs[s.id] = { totalTrades: r.trades.length, winRatePct: (w.length / Math.max(1, r.trades.length)) * 100, avgWinPct: avg(w), avgLossPct: avg(l), maxDrawdownPct: r.metrics.maxDrawdown * 100, netReturnPct: r.metrics.netReturn * 100, ...r.metrics.ladder };
  }
  const out = process.env.EVAL_INPUTS ?? 'backtest-eval-inputs.json';
  writeFileSync(out, JSON.stringify(evalInputs, null, 2));
  console.log(evalInputs);
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
