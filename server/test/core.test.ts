import { describe, expect, it } from 'vitest';
import { runBacktest } from '../src/backtest/backtest';
import { isFlat, settle, simulateBookBuy, simulateBookSell, walkBook } from '../src/engine/fill-model';
import { drawdowns } from '../src/engine/metrics';
import { Bar, HOUR_MS, StrategyDef } from '../src/strategy/types';

const book = { bids: [[100, 1], [99, 2]] as [number, number][], asks: [[101, 1], [102, 2]] as [number, number][], ts: Date.now() };

function bars(closes: number[], opts: Partial<Bar> = {}): Bar[] {
  return closes.map((c, i) => ({ openTime: i * HOUR_MS, open: c, high: c, low: c, close: c, volume: 10, quoteVolume: 10 * c, takerBuyBase: 6, ...opts }));
}

describe('fill model', () => {
  it('walks the book for VWAP', () => {
    expect(walkBook(book.asks, 2)).toBeCloseTo(101.5);
    expect(walkBook(book.asks, 10)).toBeNull();
  });

  it('buy: fee taken in BTC, spend within budget, slippage applied', () => {
    const f = simulateBookBuy(book, 100, 10, 0);
    if ('error' in f) throw new Error(f.error);
    expect(f.quoteQty).toBeLessThanOrEqual(100);
    expect(f.price).toBe(101);
    expect(f.btcDelta).toBeCloseTo(f.qty * (1 - 0.001), 12);
    expect(f.usdtDelta).toBeCloseTo(-f.quoteQty, 9);
  });

  it('sell: fee taken in USDT, adverse extra slippage', () => {
    const f = simulateBookSell(book, 1.5, 10, 10);
    if ('error' in f) throw new Error(f.error);
    const vwap = (100 * 1 + 99 * 0.5) / 1.5;
    expect(f.price).toBeCloseTo(vwap * 0.999, 9);
    expect(f.usdtDelta).toBeCloseTo(f.quoteQty * 0.999, 9);
  });

  it('rejects below min notional and treats dust as flat', () => {
    expect('error' in simulateBookBuy(book, 3, 10, 0)).toBe(true);
    expect(isFlat(0.00004, 56000)).toBe(true);
    expect(isFlat(0.001, 56000)).toBe(false);
  });

  it('round trip at an unchanged price loses about 2 fees', () => {
    const b = settle('BUY', 1, 100, 10);
    const s = settle('SELL', 0.999, 100, 10);
    expect(b.usdtDelta + s.usdtDelta).toBeCloseTo(-100 + 99.8001, 6);
  });
});

describe('backtest', () => {
  it('fills at the NEXT bar open, never at the decision close', () => {
    const closes = [...Array(30).fill(100), 110, 120, 120];
    const b = bars(closes);
    b[31].open = 115; // first observable price after the decision bar closes
    // Minimal scripted strategy: enter at the close of bar 30 (the jump to 110), then hold.
    const s: StrategyDef = {
      id: 't@1', name: 't', version: 1, description: '', params: {}, lookback: 1,
      evaluate: ({ bars: w, position }) => (w[w.length - 1].openTime === 30 * HOUR_MS && !position
        ? { signal: 'ENTER', action: 'BUY', reason: 'scripted', conditions: [] }
        : { signal: 'NONE', action: 'HOLD', reason: 'scripted', conditions: [] }),
    };
    const r = runBacktest(s, b, new Map(), new Map(), { startTime: 0, endTime: 1e15, capital: 1000, feeBps: 0, slippageBps: 0, maxExposure: 1 });
    // bought at 115, marked at 120 at bar 31 close
    const last = r.points[r.points.length - 1];
    expect(last.equity).toBeCloseTo(1000 * (120 / 115), 0);
  });

  it('drawdown math', () => {
    expect(drawdowns([100, 120, 90, 110]).max).toBeCloseTo(0.25);
    expect(drawdowns([100, 120, 90, 110]).current).toBeCloseTo(1 - 110 / 120);
  });
});
