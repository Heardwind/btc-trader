/**
 * Regression: futures results at several starting balances for the SAME strategy, period and leverage.
 * Bug (2026-12-07): the dashboard picked runs by strategy · sides · cap · period only, so the first stored
 * capital (20 USDT, no trades) answered under a "What 90 USDT became" heading next to 90 USDT benchmarks.
 */
import { describe, expect, it } from 'vitest';
import { benchFor, findRun, noFeasibleTrades, scopeRuns } from '../../web/src/futures-scope';
import { FutData, runFuturesBacktest, spotBuyHold } from '../src/futures/backtest';
import { RULES_2026_12_03 as R } from '../src/futures/rules';
import { FutStrategy } from '../src/futures/strategies';
import { Bar, HOUR_MS } from '../src/strategy/types';

const T0 = Date.UTC(2023, 0, 1);
// 48,000 → 0.001 BTC = 48 USDT < 50 minimum, so the smallest valid order is 0.002 BTC = 96 USDT.
// Then the price rises to 50,000 so a 90 USDT long at 2× makes money.
const closes = [48_000, 48_000, 48_000, 48_500, 49_000, 49_500, 50_000, 50_000, 50_000, 50_000];
const perp: Bar[] = closes.map((c, i) => ({ openTime: T0 + i * HOUR_MS, open: i ? closes[i - 1] : c, high: c, low: c, close: c, volume: 1, quoteVolume: c, takerBuyBase: 0.5 }));
const data: FutData = { perp, mark: new Map(perp.map((b) => [b.openTime, b])), premium: new Map(), funding: [], spot: perp };
const longFromHour1: FutStrategy = {
  id: 'test@1', label: 'test', hypothesis: '', lookbackHours: 1, params: {},
  evaluate: ({ perp: w }) => ({ decide: true, target: (w[w.length - 1].openTime - T0) / HOUR_MS >= 1 ? 1 : 0, reason: 'scripted', inputs: {} }),
};
const period = { start: T0, end: T0 + 10 * HOUR_MS };
const run = (capital: number, cap: number) => runFuturesBacktest(longFromHour1, data, { ...period, capital, cap, leverage: cap, sides: 'long_flat', rules: R, slipBps: 3 });

describe('same strategy, period and leverage at 20 / 50 / 90 USDT', () => {
  const r20 = run(20, 2);
  const r50 = run(50, 2);
  const r90 = run(90, 2);

  it('20 USDT at 2×: no feasible trades, ends at exactly 20 USDT, 0 %, every skip is the exchange minimum', () => {
    expect(r20.metrics.entries).toBe(0);
    expect(r20.metrics.endEquity).toBe(20);
    expect(r20.metrics.netPct).toBe(0);
    expect(r20.metrics.maxDrawdownUsdt).toBe(0);
    expect(r20.metrics.skipped).toBe(r20.metrics.entryAttempts);
    expect(r20.metrics.skippedMinimum).toBe(r20.metrics.skipped);
    expect(r20.metrics.skippedMargin).toBe(0);
  });

  it('leverage is never raised: 50 USDT at 1× is skipped, at 2× it opens exactly the 0.002 BTC minimum', () => {
    expect(run(50, 1).metrics.entries).toBe(0);
    expect(r50.metrics.entries).toBe(1);
    expect(r50.trades[0].qty).toBeCloseTo(0.002, 9);
    expect(r50.trades[0].margin).toBeCloseTo((0.002 * r50.trades[0].entryPrice) / 2, 9);
  });

  it('each capital is an independent account: results differ and each equity curve starts at its own capital', () => {
    expect(r90.trades[0].qty).toBeCloseTo(0.003, 9);
    expect(r90.metrics.endEquity).toBeGreaterThan(90);
    expect(r50.metrics.endEquity).toBeGreaterThan(50);
    expect(r50.metrics.endEquity).toBeLessThan(90);
    for (const [r, c] of [[r20, 20], [r50, 50], [r90, 90]] as const) expect(r.equity[0][1]).toBe(c);
  });

  // Stored rows as the API returns them, in storage order (20 first, the order that exposed the bug).
  const rows = [[20, r20], [50, r50], [90, r90]].flatMap(([capital, r]) =>
    ['dev', 'validation'].map((p) => ({ capital: capital as number, period: p, kind: 'primary', strategyId: 'test@1', sides: 'long_flat', cap: 2, metrics: (r as typeof r20).metrics })),
  );

  it('dashboard selection: each capital gets its own run, never another capital\'s', () => {
    for (const capital of [20, 50, 90]) {
      const hit = findRun(rows, { capital, period: 'validation', kind: 'primary', strategyId: 'test@1', sides: 'long_flat', cap: 2 });
      expect(hit?.capital).toBe(capital);
      expect(scopeRuns(rows, capital, 'validation', 'primary').every((r) => r.capital === capital)).toBe(true);
    }
    expect(findRun(rows, { capital: 90, period: 'validation', kind: 'primary', strategyId: 'test@1', sides: 'long_flat', cap: 2 })!.metrics.endEquity).toBe(r90.metrics.endEquity);
    expect(noFeasibleTrades(findRun(rows, { capital: 20, period: 'dev', kind: 'primary', strategyId: 'test@1', sides: 'long_flat', cap: 2 })!)).toBe(true);
  });

  it('missing results are null (shown as unavailable), not borrowed from another capital', () => {
    expect(findRun(rows, { capital: 90, period: 'validation', kind: 'primary', strategyId: 'test@1', sides: 'long_short', cap: 2 })).toBeNull();
    expect(findRun(rows, { capital: 30, period: 'validation', kind: 'primary', strategyId: 'test@1', sides: 'long_flat', cap: 2 })).toBeNull();
    expect(scopeRuns([{ ...rows[0], capital: undefined }], 20)).toEqual([]);
  });

  it('benchmarks are matched by capital: 20 USDT compares with a 20 USDT spot buy & hold', () => {
    const b = (capital: number) => spotBuyHold(perp, { ...period, capital, feeBps: 10, slipBps: 3 });
    const byCapital = { '20': { validation: b(20) }, '90': { validation: b(90) } };
    expect(benchFor(byCapital, 20, 'validation')!.equity[0][1]).toBeCloseTo(20, 6);
    expect(benchFor(byCapital, 90, 'validation')!.equity[0][1]).toBeCloseTo(90, 6);
    expect(benchFor(byCapital, 50, 'validation')).toBeNull();
  });
});
