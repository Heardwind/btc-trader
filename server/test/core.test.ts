import { describe, expect, it } from 'vitest';
import { runBacktest } from '../src/backtest/backtest';
import { isFlat, settle, simulateBookBuy, simulateBookSell, walkBook } from '../src/engine/fill-model';
import { drawdowns } from '../src/engine/metrics';
import { makeBreakout } from '../src/strategy/breakout';
import { Bar, HOUR_MS } from '../src/strategy/types';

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

describe('breakout strategy', () => {
  const base = makeBreakout('t@1', 't', 1, '', {});
  const flow = makeBreakout('f@1', 'f', 1, '', { useFlow: true });
  const xv = makeBreakout('x@1', 'x', 1, '', { useCoinbase: true });

  it('enters only when close exceeds the prior 24h high', () => {
    const closes = Array(30).fill(100);
    expect(base.evaluate({ bars: bars(closes), coinbase: new Map(), premium: new Map(), position: null }).action).toBe('STAY_CASH');
    closes[29] = 101;
    const r = base.evaluate({ bars: bars(closes), coinbase: new Map(), premium: new Map(), position: null });
    expect(r.action).toBe('BUY');
    expect(r.stopPrice).toBeLessThan(101);
  });

  it('skips a breakout with weak taker buying and explains why', () => {
    const closes = Array(30).fill(100);
    closes[29] = 101;
    const b = bars(closes);
    b[29].takerBuyBase = 4; // 40%
    const r = flow.evaluate({ bars: b, coinbase: new Map(), premium: new Map(), position: null });
    expect(r.action).toBe('SKIP');
    expect(r.reason).toMatch(/taker-buy share 40\.0%/);
  });

  it('treats missing Coinbase data as unavailable, never as confirmation', () => {
    const closes = Array(30).fill(100);
    closes[29] = 101;
    const r = xv.evaluate({ bars: bars(closes), coinbase: new Map(), premium: new Map(), position: null });
    expect(r.action).toBe('SKIP');
    expect(r.conditions.find((c) => c.key === 'coinbase_confirm')!.met).toBeNull();
  });

  it('exits on channel break or stop', () => {
    const closes = Array(30).fill(100);
    closes[29] = 99;
    const pos = { qty: 1, entryPrice: 100, entryTime: 0, stopPrice: 90 };
    expect(base.evaluate({ bars: bars(closes), coinbase: new Map(), premium: new Map(), position: pos }).action).toBe('SELL');
    closes[29] = 100;
    expect(base.evaluate({ bars: bars(closes), coinbase: new Map(), premium: new Map(), position: pos }).action).toBe('HOLD');
  });
});

describe('backtest', () => {
  it('fills at the NEXT bar open, never at the decision close', () => {
    const closes = [...Array(30).fill(100), 110, 120, 120];
    const b = bars(closes);
    b[31].open = 115; // first observable price after the breakout bar closes
    const s = makeBreakout('t@1', 't', 1, '', {});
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
