import { Pool } from 'pg';
import { config } from '../config';
import { loadCandles, toMap } from '../db/candles';
import { migrate } from '../db/migrate';
import { STRATEGIES } from '../strategy/registry';

import { runBacktest } from './backtest';

/**
 * Chronological split, fixed before any result was seen:
 *   dev         2022-01-01 .. 2024-07-01  (bear, recovery, ETF-launch bull)
 *   validation  2024-07-01 .. 2025-07-01
 *   holdout     2025-07-01 .. 2026-12-01  untouched; run only with ALLOW_HOLDOUT=1 for the final verdict
 */
export const PERIODS = {
  dev: [Date.UTC(2022, 0, 1), Date.UTC(2024, 6, 1)],
  validation: [Date.UTC(2024, 6, 1), Date.UTC(2025, 6, 1)],
  holdout: [Date.UTC(2025, 6, 1), Date.UTC(2026, 11, 1)],
} as const;

async function main() {
  const periods = (process.argv[2] ?? 'dev,validation').split(',') as (keyof typeof PERIODS)[];
  if (periods.includes('holdout') && process.env.ALLOW_HOLDOUT !== '1') {
    throw new Error('The holdout period is reserved. Set ALLOW_HOLDOUT=1 only for the final, pre-committed evaluation.');
  }
  const pool = new Pool({ connectionString: config.databaseUrl });
  await migrate(pool);
  const all = [Date.UTC(2021, 11, 1), Date.now()];
  const [bars, cb, prem] = await Promise.all([
    loadCandles(pool, 'binance', 'BTCUSDT', all[0], all[1]),
    loadCandles(pool, 'coinbase', 'BTC-USD', all[0], all[1]),
    loadCandles(pool, 'binance_um_premium', 'BTCUSDT', all[0], all[1]),
  ]);
  const coinbase = toMap(cb);
  const premium = toMap(prem);
  const cost = { feeBps: config.feeBps, slippageBps: config.backtestSlippageBps, fill: 'next 1h open +/- slippage', exits: 'hourly close only' };
  const rows: Record<string, unknown>[] = [];

  for (const period of periods) {
    const [start, end] = PERIODS[period];
    for (const s of STRATEGIES) {
      const r = runBacktest(s, bars, coinbase, premium, { startTime: start, endTime: end, capital: config.startingCapital, feeBps: config.feeBps, slippageBps: config.backtestSlippageBps, maxExposure: 1 });
      const m = r.metrics;
      const equity = r.points.filter((_, i) => i % 6 === 0 || i === r.points.length - 1).map((p) => [p.ts, Math.round(p.equity * 100) / 100]);
      await pool.query(
        `INSERT INTO backtest_runs (strategy_id, period, start_time, end_time, cost_model, metrics, equity, trades) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [s.id, period, new Date(start), new Date(end), JSON.stringify(cost), JSON.stringify({ ...m, benchmarks: r.benchmarks, counts: r.counts }), JSON.stringify(equity), JSON.stringify(r.trades)],
      );
      rows.push({
        period,
        strategy: s.id,
        net: `${(m.netReturn * 100).toFixed(1)}%`,
        maxDD: `${(m.maxDrawdown * 100).toFixed(1)}%`,
        sharpe: m.sharpe?.toFixed(2),
        exposure: `${((m.avgExposure ?? 0) * 100).toFixed(0)}%`,
        trades: m.closedTrades,
        win: m.winRate === null ? '-' : `${(m.winRate * 100).toFixed(0)}%`,
        avgTrade: m.avgTradeReturn === null ? '-' : `${(m.avgTradeReturn * 100).toFixed(2)}%`,
        fees: Math.round(m.fees),
        turnover: m.turnover?.toFixed(1),
        'B&H': `${(r.benchmarks.buyHold * 100).toFixed(1)}%`,
        'expMatched': r.benchmarks.exposureMatched === null ? '-' : `${(r.benchmarks.exposureMatched * 100).toFixed(1)}%`,
        skips: r.counts.SKIP ?? 0,
      });
    }
    // Stability: per-half-year net returns for each strategy.
    const halves: Record<string, Record<string, string>> = {};
    for (const s of STRATEGIES) {
      for (let t = start; t < end; ) {
        const d = new Date(t);
        const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 6, 1);
        const r = runBacktest(s, bars, coinbase, premium, { startTime: t, endTime: Math.min(next, end), capital: config.startingCapital, feeBps: config.feeBps, slippageBps: config.backtestSlippageBps, maxExposure: 1 });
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
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
