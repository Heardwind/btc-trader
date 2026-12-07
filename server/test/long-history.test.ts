import { describe, expect, it } from 'vitest';
import { buyHoldWithCosts, rolling12m, underwater } from '../src/backtest/long-history';
import { Bar, HOUR_MS } from '../src/strategy/types';

const D = 86_400_000;
describe('long-history metrics', () => {
  it('underwater: longest peak-to-recovery stretch, unrecovered tail, share of time ≥10% below peak', () => {
    const pts = [100, 110, 90, 95, 111, 120, 100, 105].map((equity, i) => ({ ts: i * D, equity }));
    const u = underwater(pts);
    // 110 at day 1 → recovered at day 4 (3 days); 120 at day 5 → never recovered by day 7 (2 days)
    expect(u.maxDays).toBe(3);
    expect(u.recovered).toBe(true);
    expect(u.share10).toBeCloseTo(4 / 8); // 90, 95 (< 99 = 90 % of 110) and 100, 105 (< 108 = 90 % of 120)
    const tail = underwater([100, 120, 80, 90, 95].map((equity, i) => ({ ts: i * D, equity })));
    expect(tail).toMatchObject({ maxDays: 3, recovered: false });
  });

  it('buy & hold with costs pays slippage and fee once and respects the 5 USDT minimum', () => {
    const bars: Bar[] = [0, 1, 2].map((i) => ({ openTime: i * HOUR_MS, open: 100_000, high: 100_000, low: 100_000, close: 100_000 * (1 + i / 10), volume: 1, quoteVolume: 1, takerBuyBase: 0 }));
    const bh = buyHoldWithCosts(bars, 0, 3 * HOUR_MS, 90);
    const px = 100_000 * 1.0003;
    const qty = Math.floor(90 / px / 0.00001) * 0.00001;
    expect(bh.endEquity).toBeCloseTo(90 - qty * px + qty * 0.999 * 120_000, 6);
    expect(buyHoldWithCosts(bars, 0, 3 * HOUR_MS, 4).endEquity).toBe(4); // below minimum: stays in cash
  });

  it('rolling 12-month windows only use windows fully inside the range', () => {
    const start = Date.UTC(2020, 0, 1);
    const pts = Array.from({ length: 800 }, (_, i) => ({ ts: start + i * D, equity: 100 + i }));
    const r = rolling12m(pts, pts, start, start + 799 * D);
    expect(r.windows).toBe(15); // starts 2020-01 .. 2021-03 fit in 799 days
    expect(r.negative).toBe(0);
  });
});
