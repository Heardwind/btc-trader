/**
 * Spot backtests are stored at several starting balances (90 USDT primary, 10,000 USDT). The dashboard must show rows,
 * benchmarks and curves of the selected capital only, and must say when a strategy cannot trade at that size.
 */
import { describe, expect, it } from 'vitest';
import { buyHoldFor, minOrderSkips, noExecutedOrders, pickCapital, scopeSpotRuns } from '../../web/src/spot-scope';

const run = (strategyId: string, capital: number, period: string, endEquity: number, fills = 1, counts?: Record<string, number>) => ({ strategyId, capital, period, metrics: { endEquity, fills, counts } });
const runs = [
  run('a@1', 10_000, 'validation', 16_000),
  run('a@1', 90, 'validation', 150),
  run('b@1', 90, 'validation', 160),
  run('h4@1', 90, 'validation', 90, 0),
  run('a@1', 90, 'dev', 120, 3, { SKIP_MIN_ORDER: 7 }),
];

describe('spot capital scoping', () => {
  it('never mixes capitals or periods and sorts by ending balance', () => {
    const r = scopeSpotRuns(runs, 90, 'validation');
    expect(r.map((x) => x.strategyId)).toEqual(['b@1', 'a@1', 'h4@1']);
    expect(r.every((x) => x.capital === 90)).toBe(true);
    expect(scopeSpotRuns(runs, 10_000, 'validation').map((x) => x.metrics.endEquity)).toEqual([16_000]);
    expect(scopeSpotRuns(runs, 50, 'validation')).toEqual([]);
  });

  it('takes the buy-and-hold curve of the same capital', () => {
    const bh = { '90': { validation: [[0, 90]] as [number, number][] }, '10000': { validation: [[0, 10_000]] as [number, number][] } };
    expect(buyHoldFor(bh, 90, 'validation')![0][1]).toBe(90);
    expect(buyHoldFor(bh, 10_000, 'validation')![0][1]).toBe(10_000);
    expect(buyHoldFor(bh, 90, 'dev')).toBeNull();
  });

  it('defaults to the primary capital and keeps a valid stored choice', () => {
    expect(pickCapital([90, 10_000], 90, null)).toBe(90);
    expect(pickCapital([90, 10_000], 90, 10_000)).toBe(10_000);
    expect(pickCapital([90, 10_000], 90, 20)).toBe(90);
  });

  it('flags runs with no executed order and counts minimum-order skips', () => {
    expect(noExecutedOrders(runs[3])).toBe(true);
    expect(noExecutedOrders(runs[1])).toBe(false);
    expect(minOrderSkips(runs[4])).toBe(7);
    expect(minOrderSkips(runs[1])).toBe(0);
  });
});
