/**
 * Pre-registered futures runs (docs/RESEARCH.md §13.3): primary grid, 2× slippage stress, one sensitivity
 * pair per strategy. Dev and validation only; the holdout is refused.
 *   pnpm futures-backtest            → primary + stress + sensitivity, stored in futures_backtests
 */
import { writeFileSync } from 'fs';
import { Pool } from 'pg';
import { PERIODS } from '../backtest/periods';
import { config } from '../config';
import { loadCandles, toMap } from '../db/candles';
import { migrate } from '../db/migrate';
import { HOUR_MS } from '../strategy/types';
import { FutData, FutResult, runFuturesBacktest, spotBuyHold } from './backtest';
import { RULES_2026_12_03 } from './rules';
import { FUT_PRIMARY, FUT_SENSITIVITY, FutStrategy, Sides } from './strategies';

export const FUT_CAPITAL = 90; // the pre-registered account size; sensitivity runs and evaluation reports use it
export const FUT_CAPITALS = [20, 50, 90]; // independent accounts: same rules, dates, costs and caps
export const FUT_SLIP_BPS = 3;
export const SPOT_FEE_BPS = 10;
const RUN_PERIODS = ['dev', 'validation'] as const;
const SIDES: Sides[] = ['long_flat', 'long_short'];
const CAPS = [1, 2];

export async function loadFutData(pool: Pool, from: number, to: number): Promise<FutData> {
  const perp = await loadCandles(pool, 'binance_um', 'BTCUSDT', from, to);
  const mark = toMap(await loadCandles(pool, 'binance_um_mark', 'BTCUSDT', from, to));
  const prem = await loadCandles(pool, 'binance_um_premium', 'BTCUSDT', from, to);
  const spot = await loadCandles(pool, 'binance', 'BTCUSDT', from, to);
  const f = await pool.query(`SELECT funding_time, funding_rate, mark_price FROM funding_rates WHERE symbol='BTCUSDT' AND funding_time >= $1 AND funding_time < $2 ORDER BY funding_time`, [new Date(from), new Date(to)]);
  for (let i = 1; i < perp.length; i++) if (perp[i].openTime - perp[i - 1].openTime !== HOUR_MS) throw new Error(`perp gap at ${new Date(perp[i - 1].openTime).toISOString()}`);
  return {
    perp,
    mark,
    premium: new Map(prem.map((b) => [b.openTime, b.close])),
    funding: f.rows.map((r) => ({ time: new Date(r.funding_time).getTime(), rate: r.funding_rate, mark: r.mark_price })),
    spot,
  };
}

async function store(pool: Pool, r: FutResult, period: string, kind: string, variant: string | null, slipBps: number, capital: number) {
  await pool.query(
    `INSERT INTO futures_backtests (strategy_id, sides, cap, period, kind, variant, cost_model, metrics, equity, trades, skips, capital) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [r.strategyId, r.sides, r.cap, period, kind, variant, JSON.stringify({ ...RULES_2026_12_03, slipBps, capital, fill: 'next perp 1h open + 31 s ± slippage, taker' }), JSON.stringify(r.metrics), JSON.stringify(r.equity), JSON.stringify(r.trades), JSON.stringify(r.skips), capital],
  );
}

const f2 = (n: number) => (n >= 0 ? '+' : '') + n.toFixed(2);

async function main() {
  if (process.env.ALLOW_HOLDOUT) throw new Error('The futures holdout is reserved and is not run by this script.');
  const pool = new Pool({ connectionString: config.databaseUrl });
  await migrate(pool);
  const data = await loadFutData(pool, Date.UTC(2021, 4, 1), PERIODS.validation[1] + 2 * HOUR_MS);
  const evalInputs: Record<string, unknown> = {};
  const rows: Record<string, string | number>[] = [];
  const run = async (s: FutStrategy, sides: Sides, cap: number, period: (typeof RUN_PERIODS)[number], slipBps: number, kind: string, variant: string | null, capital = FUT_CAPITAL) => {
    const [start, end] = PERIODS[period];
    const r = runFuturesBacktest(s, data, { start, end, capital, cap, leverage: cap, sides, rules: RULES_2026_12_03, slipBps });
    if (Math.abs(r.metrics.identityError) > 1e-6) throw new Error(`equity identity broken for ${s.id} ${sides} ${cap}x ${period}: ${r.metrics.identityError}`);
    await store(pool, r, period, kind, variant, slipBps, capital);
    return r;
  };
  await pool.query(`DELETE FROM futures_backtests`);
  for (const kind of ['primary', 'stress'] as const) {
    const slip = kind === 'primary' ? FUT_SLIP_BPS : 2 * FUT_SLIP_BPS;
    for (const capital of FUT_CAPITALS)
    for (const s of FUT_PRIMARY)
      for (const cap of CAPS)
        for (const sides of SIDES)
          for (const period of RUN_PERIODS) {
            const r = await run(s, sides, cap, period, slip, kind, kind === 'stress' ? `slippage ${slip} bps` : null, capital);
            const m = r.metrics;
            if (kind === 'primary') {
              rows.push({ usdt: capital, strat: s.label, sides, cap: `${cap}x`, period, end: m.endEquity.toFixed(2), net: f2(m.netPnl), pct: (m.netPct * 100).toFixed(1), ddU: m.maxDrawdownUsdt.toFixed(2), ddP: (m.maxDrawdownPct * 100).toFixed(1), long: f2(m.longPnl), short: f2(m.shortPnl), fees: m.fees.toFixed(2), fund: f2(m.netFunding), liq: m.liquidations, entries: m.entries, rt: m.roundTrips, skip: m.skipped, skMin: m.skippedMinimum, skMar: m.skippedMargin, att: m.entryAttempts });
              if (capital !== FUT_CAPITAL) continue; // evaluation reports stay on the pre-registered 90 USDT runs
              const key = `${s.id}|${sides}|${cap}`;
              const acc = (evalInputs[key] as { trades: number[] } | undefined) ?? { trades: [] };
              acc.trades.push(...r.trades.filter((t) => !t.open).map((t) => t.netPnl! / t.equityAtEntry));
              evalInputs[key] = { ...acc, maxDd: Math.max((evalInputs[key] as { maxDd?: number } | undefined)?.maxDd ?? 0, m.maxDrawdownPct) };
            } else {
              rows.push({ usdt: capital, strat: s.label, sides, cap: `${cap}x`, period: `${period} @${slip}bps`, end: m.endEquity.toFixed(2), net: f2(m.netPnl), pct: (m.netPct * 100).toFixed(1), ddU: m.maxDrawdownUsdt.toFixed(2), ddP: (m.maxDrawdownPct * 100).toFixed(1), long: f2(m.longPnl), short: f2(m.shortPnl), fees: m.fees.toFixed(2), fund: f2(m.netFunding), liq: m.liquidations, entries: m.entries, rt: m.roundTrips, skip: m.skipped, skMin: m.skippedMinimum, skMar: m.skippedMargin, att: m.entryAttempts });
            }
          }
  }
  for (const base of FUT_PRIMARY)
    for (const s of FUT_SENSITIVITY[base.id])
      for (const sides of SIDES)
        for (const period of RUN_PERIODS) {
          const r = await run(s, sides, 1, period, FUT_SLIP_BPS, 'sensitivity', s.id);
          const m = r.metrics;
          rows.push({ usdt: FUT_CAPITAL, strat: s.label, sides, cap: '1x', period: `${period} (sens)`, end: m.endEquity.toFixed(2), net: f2(m.netPnl), pct: (m.netPct * 100).toFixed(1), ddU: m.maxDrawdownUsdt.toFixed(2), ddP: (m.maxDrawdownPct * 100).toFixed(1), long: f2(m.longPnl), short: f2(m.shortPnl), fees: m.fees.toFixed(2), fund: f2(m.netFunding), liq: m.liquidations, entries: m.entries, rt: m.roundTrips, skip: m.skipped, skMin: m.skippedMinimum, skMar: m.skippedMargin, att: m.entryAttempts });
        }
  for (const capital of FUT_CAPITALS)
  for (const period of RUN_PERIODS) {
    const [start, end] = PERIODS[period];
    const b = spotBuyHold(data.spot, { start, end, capital, feeBps: SPOT_FEE_BPS, slipBps: FUT_SLIP_BPS });
    rows.push({ usdt: capital, strat: 'Spot BTC buy & hold', sides: '-', cap: '-', period, end: b.endEquity.toFixed(2), net: f2(b.netPnl), pct: (b.netPct * 100).toFixed(1), ddU: b.maxDrawdownUsdt.toFixed(2), ddP: (b.maxDrawdownPct * 100).toFixed(1), long: f2(b.netPnl), short: '-', fees: b.fees.toFixed(2), fund: '-', liq: 0, entries: 1, rt: 0, skip: 0, att: 1 });
  }
  console.table(rows);
  if (process.env.EVAL_INPUTS) writeFileSync(process.env.EVAL_INPUTS, JSON.stringify(evalInputs));
  await pool.end();
}

if (require.main === module)
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
