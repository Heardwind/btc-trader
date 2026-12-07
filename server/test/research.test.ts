import { describe, expect, it } from 'vitest';
import { runBacktest } from '../src/backtest/backtest';
import { runLadderBacktest } from '../src/backtest/ladder-backtest';
import { dailyVol, ensembleState, makeDonchianEnsemble, replayDonchian } from '../src/strategy/ensemble';
import { makeLowCloseReversion } from '../src/strategy/extremes';
import { H5_PARAMS, LADDERS, STRATEGIES, ALL_STRATEGIES, RESEARCH } from '../src/strategy/registry';
import { Bar, HOUR_MS, StrategyDef } from '../src/strategy/types';

const DAY = 24 * HOUR_MS;
const empty = new Map<number, Bar>();

/** Hourly bars, flat within each UTC day, so the daily close of day d is `daily[d]`. */
function fromDaily(daily: number[]): Bar[] {
  const out: Bar[] = [];
  daily.forEach((c, d) => {
    for (let h = 0; h < 24; h++) {
      const prev = h ? c : d ? daily[d - 1] : c;
      out.push({ openTime: d * DAY + h * HOUR_MS, open: prev, high: Math.max(prev, c), low: Math.min(prev, c), close: c, volume: 1, quoteVolume: c, takerBuyBase: 0.5 });
    }
  });
  return out;
}

describe('H5 Donchian ensemble (source rules)', () => {
  it('enters at the n-day high close, starts the stop at the channel midpoint, and never lowers it', () => {
    const closes = [100, 101, 102, 103, 104]; // day 4 closes at the 5-day high
    const m = replayDonchian(closes, 5);
    expect(m.pos).toBe(1);
    expect(m.changedToday).toBe(true);
    expect(m.stop).toBe(102); // (104 + 100) / 2
    const m2 = replayDonchian([...closes, 103], 5); // mid of [101..104] = 102.5 > 102 → ratchets up, close 103 > 102
    expect(m2.pos).toBe(1);
    expect(m2.stop).toBe(102.5);
    const m3 = replayDonchian([...closes, 103, 102.5], 5); // close at the stop → exit
    expect(m3.pos).toBe(0);
    expect(m3.changedToday).toBe(true);
  });

  it('sizes each long model at min(cap, target vol / realized vol) and averages over all models', () => {
    const closes = Array.from({ length: 400 }, (_, i) => 100 * Math.exp(0.002 * i + (i % 2 ? 0.02 : -0.02)));
    const p = { ...H5_PARAMS, lookbacks: [5, 10], replayDays: 400 };
    const st = ensembleState(closes, p);
    const vol = dailyVol(closes, 90)!;
    expect(vol).toBeGreaterThan(0.5);
    const w = Math.min(0.25 / vol, 1);
    const longs = st.models.filter((m) => m.pos === 1).length;
    expect(st.target).toBeCloseTo((w * longs) / 2, 10);
  });

  it('decides only at the 00:00 UTC close and rebalances to the target there', () => {
    const daily = Array.from({ length: 560 }, (_, d) => 100 + d * 0.5 + (d % 3) * 0.2);
    const s = makeDonchianEnsemble('h5@t', 'h5', 0, '', H5_PARAMS);
    const bars = fromDaily(daily);
    const atClose = bars.slice(0, (559 + 1) * 24); // last bar = 23:00 of day 559 → daily close
    const r = s.evaluate({ bars: atClose.slice(-s.lookback), coinbase: empty, premium: empty, position: null, exposure: 0 });
    expect(r.signal).toBe('REBALANCE');
    expect(r.targetExposure!).toBeGreaterThan(0);
    const mid = atClose.slice(0, -5);
    expect(s.evaluate({ bars: mid.slice(-s.lookback), coinbase: empty, premium: empty, position: null, exposure: 0 }).signal).toBe('NONE');
  });

  it('skips a vol-only rebalance inside the 20 % drift threshold', () => {
    const daily = Array.from({ length: 560 }, (_, d) => 100 + d * 0.5 + (d % 3) * 0.2);
    const s = makeDonchianEnsemble('h5@t', 'h5', 0, '', H5_PARAMS);
    const bars = fromDaily(daily).slice(-s.lookback);
    const first = s.evaluate({ bars, coinbase: empty, premium: empty, position: null, exposure: 0 });
    const target = first.targetExposure!;
    // Same bar, now already holding 90 % of the target: only vol drift could trigger, and 10 % < 20 %.
    // (Today is a signal day only if a model flipped; make sure we test a non-flip day.)
    const st = ensembleState(daily.slice(-540), H5_PARAMS);
    if (!st.signalEvent) {
      const r = s.evaluate({ bars, coinbase: empty, premium: empty, position: { qty: 1, entryPrice: 100, entryTime: 0, stopPrice: null }, exposure: target * 0.9 });
      expect(r.signal).toBe('NONE');
    }
  });
});

describe('H6 10-day low, hold one day (source rule)', () => {
  const s = makeLowCloseReversion('h6@t', 'h6', 0, '', { days: 10 });
  const at = (daily: number[], pos: boolean) => {
    const bars = fromDaily(daily);
    return s.evaluate({ bars: bars.slice(-s.lookback), coinbase: empty, premium: empty, position: pos ? { qty: 1, entryPrice: 1, entryTime: 0, stopPrice: null } : null });
  };
  it('buys when the daily close is the lowest of the last 10', () => {
    expect(at([...Array(12).fill(100), 99], false).action).toBe('BUY');
    expect(at([...Array(12).fill(100), 101], false).action).toBe('STAY_CASH');
  });
  it('sells at the next daily close unless that is another 10-day low', () => {
    expect(at([...Array(12).fill(100), 99, 99.5], true).action).toBe('SELL');
    expect(at([...Array(12).fill(100), 99, 98], true).action).toBe('HOLD');
  });
});

describe('spot exchange minimums in the backtester', () => {
  const always: StrategyDef = {
    id: 'buy@t', name: 'b', version: 0, description: '', params: {}, lookback: 1,
    evaluate: ({ position }) => (position ? { signal: 'NONE', action: 'HOLD', reason: '', conditions: [] } : { signal: 'ENTER', action: 'BUY', reason: '', conditions: [] }),
  };
  const bars = Array.from({ length: 5 }, (_, i) => ({ openTime: i * HOUR_MS, open: 100_000, high: 100_000, low: 100_000, close: 100_000, volume: 1, quoteVolume: 1, takerBuyBase: 0.5 }));
  const o = { startTime: 0, endTime: 1e15, feeBps: 10, slippageBps: 3, maxExposure: 1 };

  it('does not send an order below 5 USDT and counts the skip', () => {
    const r = runBacktest(always, bars, empty, empty, { ...o, capital: 4 });
    expect(r.metrics.fills).toBe(0);
    expect(r.counts.SKIP_MIN_ORDER).toBeGreaterThan(0);
    expect(r.metrics.endEquity).toBe(4);
  });

  it('floors 90 USDT to the 0.00001 BTC step and never spends more than the balance', () => {
    const r = runBacktest(always, bars, empty, empty, { ...o, capital: 90 });
    expect(r.metrics.fills).toBe(1);
    const t = r.points[r.points.length - 1];
    expect(t.exposure!).toBeGreaterThan(0.98);
    // 90 / (100,000 × 1.0003) = 0.000899… → 0.00089 BTC; cost 89.03 USDT; 0.97 USDT stays in cash.
    expect(t.equity).toBeLessThan(90);
    expect(t.equity).toBeGreaterThan(89.8);
  });

  it('H4 ladders cannot fund a 1,000 USDT lot from 90 USDT', () => {
    const daily = Array.from({ length: 10 }, (_, d) => (d < 5 ? 100_000 : 90_000));
    const r = runLadderBacktest(LADDERS[0], fromDaily(daily), { ...o, capital: 90 });
    expect(r.metrics.fills).toBe(0);
    expect(r.metrics.endEquity).toBe(90);
  });
});

describe('registry after the H1 deletion', () => {
  it('contains no breakout variant and labels every strategy', () => {
    const ids = ALL_STRATEGIES.map((s) => s.id);
    for (const gone of ['breakout_baseline@1', 'breakout_confirmed@1', 'breakout_confirmed_prem@1', 'breakout_flow@1', 'breakout_xvenue@1']) expect(ids).not.toContain(gone);
    expect(ids).toEqual(expect.arrayContaining(['trend_sma100d@1', 'voltarget_50@1', 'ladder_fixed2@1', 'ladder_aging@1', 'donchian_ens25@1', 'lowclose10_1d@1']));
    for (const id of ids) expect(RESEARCH[id]).toBeDefined();
    expect(STRATEGIES.every((s) => !s.id.startsWith('breakout'))).toBe(true);
  });
});
