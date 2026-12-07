import { describe, expect, it } from 'vitest';
import { runBacktest } from '../src/backtest/backtest';
import { LotTracker } from '../src/engine/metrics';
import { dailyCloses, DAY_MS, isDailyCloseBar, makeSmaTrend, makeVolTarget, realizedVol } from '../src/strategy/daily';
import { Bar, HOUR_MS } from '../src/strategy/types';

/** Hourly bars starting at UTC midnight; `closeAt(i)` gives each bar's close (open = previous close). */
function hourly(n: number, closeAt: (i: number) => number, start = 0): Bar[] {
  const out: Bar[] = [];
  for (let i = 0; i < n; i++) {
    const c = closeAt(i);
    const o = i ? closeAt(i - 1) : c;
    out.push({ openTime: start + i * HOUR_MS, open: o, high: Math.max(o, c), low: Math.min(o, c), close: c, volume: 1, quoteVolume: c, takerBuyBase: 0.5 });
  }
  return out;
}
const empty = new Map<number, Bar>();
const trend = makeSmaTrend('t@1', 't', 1, '', { smaDays: 3 });
const vt = makeVolTarget('v@1', 'v', 1, '', { targetVol: 0.5, volDays: 2, band: 0.1, maxExposure: 1 });

describe('daily closes', () => {
  it('identifies the 23:00 UTC bar as the daily close', () => {
    expect(isDailyCloseBar(23 * HOUR_MS)).toBe(true);
    expect(isDailyCloseBar(22 * HOUR_MS)).toBe(false);
    expect(isDailyCloseBar(DAY_MS + 23 * HOUR_MS)).toBe(true);
  });

  it('takes 23:00 closes, using the live close as provisional "today" between closes', () => {
    const b = hourly(24 * 3, (i) => 100 + i); // day d close = 100 + 24d + 23
    const done = dailyCloses(b, 3);
    expect(done.provisional).toBe(false);
    expect(done.closes).toEqual([123, 147, 171]);
    const mid = dailyCloses(b.slice(0, 24 * 2 + 5), 3); // 04:00 bar of day 2 is last (close 152)
    expect(mid.provisional).toBe(true);
    expect(mid.closes).toEqual([123, 147, 152]);
  });

  it('reports a missing daily close as null instead of borrowing another hour', () => {
    const b = hourly(24 * 3, (i) => 100 + i).filter((x) => x.openTime !== 23 * HOUR_MS);
    expect(dailyCloses(b, 3).closes).toEqual([null, 147, 171]);
  });
});

describe('H2 daily trend', () => {
  it('acts only at the daily close, enters above the SMA and exits below it', () => {
    const up = hourly(24 * 4, (i) => 100 + i);
    const at22 = up.slice(0, 24 * 4 - 1);
    expect(trend.evaluate({ bars: at22, coinbase: empty, premium: empty, position: null }).signal).toBe('NONE');
    expect(trend.evaluate({ bars: up, coinbase: empty, premium: empty, position: null }).action).toBe('BUY');

    const down = hourly(24 * 4, (i) => 300 - i);
    const pos = { qty: 1, entryPrice: 300, entryTime: 0, stopPrice: null };
    expect(trend.evaluate({ bars: down, coinbase: empty, premium: empty, position: pos }).action).toBe('SELL');
    expect(trend.evaluate({ bars: down, coinbase: empty, premium: empty, position: null }).action).toBe('STAY_CASH');
  });

  it('skips entry when the SMA history is incomplete', () => {
    const b = hourly(24 * 4, (i) => 100 + i).filter((x) => x.openTime !== DAY_MS + 23 * HOUR_MS);
    const r = trend.evaluate({ bars: b, coinbase: empty, premium: empty, position: null });
    expect(r.action).toBe('SKIP');
    expect(r.conditions.find((c) => c.key === 'sma_history')!.met).toBe(false);
  });
});

describe('H3 volatility target', () => {
  // Alternating +/- r log returns: hourly sd ≈ r, annualized ≈ r * sqrt(8760).
  const zigzag = (r: number) => hourly(24 * 3, (i) => 100 * Math.exp(i % 2 ? r : 0));

  it('computes annualized realized vol from hourly log returns', () => {
    const { vol, n } = realizedVol(zigzag(0.005), 48);
    expect(n).toBe(48);
    expect(vol!).toBeCloseTo(0.005 * Math.sqrt(48 / 47) * Math.sqrt(8760), 2);
  });

  it('targets min(100%, 50% / vol) and respects the 10-point band', () => {
    const b = zigzag(0.005); // vol ≈ 0.47 → target 100%
    const r = vt.evaluate({ bars: b, coinbase: empty, premium: empty, position: null, exposure: 0 });
    expect(r.signal).toBe('REBALANCE');
    expect(r.targetExposure).toBeCloseTo(1, 5);
    const pos = { qty: 1, entryPrice: 100, entryTime: 0, stopPrice: null };
    expect(vt.evaluate({ bars: b, coinbase: empty, premium: empty, position: pos, exposure: 0.95 }).signal).toBe('NONE');

    const hot = zigzag(0.0107); // vol ≈ 1.0 → target ≈ 50%
    const h = vt.evaluate({ bars: hot, coinbase: empty, premium: empty, position: pos, exposure: 1 });
    expect(h.signal).toBe('REBALANCE');
    expect(h.action).toBe('SELL');
    expect(h.targetExposure!).toBeGreaterThan(0.45);
    expect(h.targetExposure!).toBeLessThan(0.55);
  });

  it('never rebalances between daily closes', () => {
    const b = zigzag(0.005).slice(0, -3);
    expect(vt.evaluate({ bars: b, coinbase: empty, premium: empty, position: null, exposure: 0 }).signal).toBe('NONE');
  });
});

describe('lot accounting', () => {
  it('equals proceeds minus cost for one buy and one full sell', () => {
    const lot = new LotTracker();
    lot.apply({ side: 'BUY', qty: 1, price: 100, quoteQty: 100, fee: 0.001, feeUsdt: 0.1, ts: 0 });
    const t = lot.apply({ side: 'SELL', qty: 0.999, price: 110, quoteQty: 109.89, fee: 0.10989, feeUsdt: 0.10989, ts: 1 })!;
    expect(t.netPnl).toBeCloseTo(109.89 - 0.10989 - 100, 9);
    expect(t.entryPrice).toBe(100);
  });

  it('carries partial rebalances at average cost into one round trip', () => {
    const lot = new LotTracker();
    lot.apply({ side: 'BUY', qty: 1, price: 100, quoteQty: 100, fee: 0, feeUsdt: 0, ts: 0 });
    expect(lot.apply({ side: 'SELL', qty: 0.5, price: 120, quoteQty: 60, fee: 0, feeUsdt: 0, ts: 1 })).toBeNull();
    lot.apply({ side: 'BUY', qty: 0.5, price: 80, quoteQty: 40, fee: 0, feeUsdt: 0, ts: 2 });
    expect(lot.avgEntryPrice).toBeCloseTo(90, 9);
    const t = lot.apply({ side: 'SELL', qty: 1, price: 100, quoteQty: 100, fee: 0, feeUsdt: 0, ts: 3 })!;
    expect(t.netPnl).toBeCloseTo(60 + 100 - 140, 9);
  });
});

describe('backtest with daily strategies', () => {
  const opts = { startTime: 0, endTime: 1e15, capital: 10_000, feeBps: 10, slippageBps: 3, maxExposure: 1 };

  it('starts at exactly the starting capital and fills a daily entry at the next hourly open', () => {
    const b = hourly(24 * 6, (i) => 100 + i);
    const r = runBacktest(trend, b, empty, empty, opts);
    expect(r.points[0].equity).toBe(10_000);
    expect(r.metrics.fills).toBe(1);
    // The first daily close with a full 3-day SMA is the 23:00 bar of day 3 (index 95). The fill is priced at
    // bar 96's open (+ slippage); as for every strategy, the position is marked from the decision bar's point on.
    const firstInvested = r.points.findIndex((p) => (p.exposure ?? 0) > 0.5);
    expect(r.points[firstInvested].ts).toBe(96 * HOUR_MS);
    expect(r.points[firstInvested - 1].exposure).toBe(0);
  });

  it('rebalances toward the target, then holds inside the band', () => {
    const b = hourly(24 * 8, (i) => 100 * Math.exp(i % 2 ? 0.0107 : 0)); // vol ≈ 100% → ~50% BTC
    const r = runBacktest(vt, b, empty, empty, opts);
    expect(r.metrics.fills).toBe(1);
    expect(r.points[r.points.length - 1].exposure!).toBeGreaterThan(0.45);
    expect(r.points[r.points.length - 1].exposure!).toBeLessThan(0.56);
  });

});

describe('D2 regression: H2 with less history than its SMA window', () => {
  it('returns SKIP (rule: missing daily closes → no entry) instead of throwing', async () => {
    const { makeSmaTrend } = await import('../src/strategy/daily');
    const s = makeSmaTrend('t', 't', 1, 't', { smaDays: 100 });
    const t0 = Date.UTC(2026, 0, 1);
    const bars = Array.from({ length: 50 * 24 }, (_, i) => ({ openTime: t0 + i * 3_600_000, open: 1, high: 1, low: 1, close: 1, volume: 1, quoteVolume: 1, takerBuyBase: 0 }));
    const r = s.evaluate({ bars, coinbase: new Map(), premium: new Map(), position: null, exposure: 0 });
    expect(r.action).toBe('SKIP');
    expect(r.reason).toMatch(/50\/100 daily closes/);
  });
});
