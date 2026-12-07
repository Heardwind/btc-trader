import { describe, expect, it } from 'vitest';
import { LIVE_STRATEGIES, liveStrategyCatalog, standingTarget } from '../src/live/allocation';
import { ALL_STRATEGIES, getStrategy, H5_PARAMS, RESEARCH } from '../src/strategy/registry';
import { dailyCloses } from '../src/strategy/daily';
import { ensembleState } from '../src/strategy/ensemble';
import { Bar, HOUR_MS } from '../src/strategy/types';

const D0 = Date.UTC(2026, 11, 1);
const dc = D0 - HOUR_MS;
const fromDaily = (daily: number[]): Bar[] => {
  const out: Bar[] = [];
  daily.forEach((c, d) => {
    for (let h = 0; h < 24; h++) {
      const openTime = dc - (daily.length - 1 - d) * 24 * HOUR_MS - (23 - h) * HOUR_MS;
      out.push({ openTime, open: c, high: c, low: c, close: c, volume: 1, quoteVolume: c, takerBuyBase: 0 });
    }
  });
  return out;
};

describe('live strategy catalog', () => {
  it('is exactly the Spot registry (H2, H3, H5, H6, H4-A, H4-B), with research verdicts and no deleted ids', () => {
    expect(LIVE_STRATEGIES).toEqual(ALL_STRATEGIES.map((s) => s.id));
    expect(LIVE_STRATEGIES.sort()).toEqual(['donchian_ens25@1', 'ladder_aging@1', 'ladder_fixed2@1', 'lowclose10_1d@1', 'trend_sma100d@1', 'voltarget_50@1']);
    for (const c of liveStrategyCatalog()) expect(c.verdict).toBe(RESEARCH[c.id].verdict);
    expect(LIVE_STRATEGIES.some((x) => x.startsWith('breakout'))).toBe(false);
  });

  it('H6: 100 % BTC exactly when the daily close is a 10-day low (hold one more day on another low), else 0 %', () => {
    const base = Array.from({ length: 20 }, (_, d) => 50000 + (d % 3) * 100);
    const low = standingTarget('lowclose10_1d@1', fromDaily([...base.slice(0, -1), 49000]), dc);
    expect(low.share).toBe(1);
    const notLow = standingTarget('lowclose10_1d@1', fromDaily([...base.slice(0, -2), 49000, 49500]), dc);
    expect(notLow.share).toBe(0);
    // same answer as the frozen evaluate() for a held position: HOLD on a new low, EXIT otherwise
    const s = getStrategy('lowclose10_1d@1');
    const pos = { qty: 1, entryPrice: 49000, entryTime: 0, stopPrice: null };
    expect(s.evaluate({ bars: fromDaily([...base.slice(0, -2), 49000, 49500]), coinbase: new Map(), premium: new Map(), position: pos }).signal).toBe('EXIT');
    expect(s.evaluate({ bars: fromDaily([...base.slice(0, -2), 49000, 48000]), coinbase: new Map(), premium: new Map(), position: pos }).action).toBe('HOLD');
  });

  it('H5: target and band follow the ensemble rule (band 0 on a signal day, else 20 % of the target)', () => {
    const daily = Array.from({ length: 560 }, (_, d) => 30000 + 4000 * Math.sin(d / 9) + 1500 * Math.sin(d * 1.7) + d * 5);
    const bars = fromDaily(daily);
    const t = standingTarget('donchian_ens25@1', bars, dc);
    const st = ensembleState(dailyCloses(bars.slice(-(H5_PARAMS.replayDays * 24 + 24)), H5_PARAMS.replayDays).closes, H5_PARAMS);
    expect(t.share).toBeCloseTo(st.target!, 12);
    expect(t.band).toBeCloseTo(st.signalEvent || st.target === 0 ? 0 : 0.2 * st.target!, 12);
  });
});
