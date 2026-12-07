import { describe, expect, it } from 'vitest';
import { FutData, runFuturesBacktest } from '../src/futures/backtest';
import { fundingAmount, liquidationPrice, RULES_2026_12_03 as R, sizeEntry } from '../src/futures/rules';
import { applySides, F1, F2, FutStrategy, makePremRev } from '../src/futures/strategies';
import { Bar, HOUR_MS } from '../src/strategy/types';

const size = (price: number, cap: number, equity = 90) => sizeEntry({ price, equity, free: equity, cap, leverage: cap, rules: R });

describe('90 USDT feasibility on BTCUSDT perpetual rules (step 0.001, min notional 50, taker 0.05%)', () => {
  it('at the 2026-12-03 mark 52,879.5: 1× trades 0.001 BTC, 2× trades 0.003 BTC', () => {
    const a = size(52_879.5, 1);
    expect(a.ok).toBe(true);
    expect(a.qty).toBe(0.001);
    expect(a.notional).toBeCloseTo(52.8795, 6);
    expect(a.margin).toBeCloseTo(52.8795, 6);
    expect(a.roundTripFee).toBeCloseTo(0.0528795, 6);
    expect(a.freeAfter).toBeCloseTo(90 - 52.8795 - 0.02643975, 6);
    const b = size(52_879.5, 2);
    expect(b.qty).toBe(0.003);
    expect(b.margin).toBeCloseTo(79.31925, 5);
    expect(b.notional / 90).toBeLessThanOrEqual(2);
  });

  it('skips instead of rounding up: above 90k at 1×, and between 45k and 50k where one step < 50 USDT', () => {
    const hi = size(95_000, 1);
    expect(hi.ok).toBe(false);
    expect(hi.qty).toBe(0);
    expect(hi.reason).toMatch(/buys < 0.001 BTC/);
    const mid = size(48_000, 1);
    expect(mid.ok).toBe(false);
    expect(mid.reason).toMatch(/below the 50 USDT minimum notional/);
    expect(size(95_000, 2).qty).toBe(0.001); // 2× fits one step
  });

  it('1× margin plus the opening fee must be funded: 90 USDT at 30,000 opens 0.002, not 0.003', () => {
    const z = size(30_000, 1);
    expect(z.capNotional).toBe(90);
    expect(z.qty).toBe(0.002);
  });

  it('isolated liquidation prices (MMR 2.5%): 1× long never, 1× short ≈ +95%, 2× long ≈ −49%', () => {
    expect(liquidationPrice(1, 0.001, 50_000, 50, 0.025)).toBe(0);
    expect(liquidationPrice(-1, 0.001, 50_000, 50, 0.025)).toBeCloseTo(100_000 / 1.025, 6);
    expect(liquidationPrice(1, 0.002, 50_000, 50, 0.025)).toBeCloseTo(25_000 / 0.975, 6);
    expect(fundingAmount(-1, 0.002, 50_000, 0.0001)).toBeCloseTo(0.01, 10); // short receives positive funding
    expect(fundingAmount(1, 0.002, 50_000, 0.0001)).toBeCloseTo(-0.01, 10);
  });
});

// ---- account simulation on scripted hours --------------------------------------------------------------
const T0 = Date.UTC(2023, 0, 1);
function scripted(closes: number[], markOver: Record<number, Partial<Bar>> = {}): FutData {
  const perp: Bar[] = closes.map((c, i) => ({ openTime: T0 + i * HOUR_MS, open: i ? closes[i - 1] : c, high: c, low: c, close: c, volume: 1, quoteVolume: c, takerBuyBase: 0.5 }));
  const mark = new Map(perp.map((b, i) => [b.openTime, { ...b, ...markOver[i] }]));
  return { perp, mark, premium: new Map(), funding: [], spot: perp };
}
/** Test strategy: target by hour index (decides every hour). */
const byHour = (targets: Record<number, -1 | 0 | 1>): FutStrategy => ({
  id: 'test@1', label: 'test', hypothesis: '', lookbackHours: 1, params: {},
  evaluate: ({ perp }) => {
    const i = (perp[perp.length - 1].openTime - T0) / HOUR_MS;
    return { decide: i in targets, target: targets[i] ?? 0, reason: 'scripted', inputs: {} };
  },
});
const opts = (cap: number, sides: 'long_flat' | 'long_short' = 'long_short') => ({ start: T0, end: T0 + 100 * HOUR_MS, capital: 90, cap, leverage: cap, sides, rules: R, slipBps: 3 });

describe('short trade accounting: size, fees, funding at settlement times, close, balance', () => {
  // Decide short at the close of hour 1 (40,000) → fill at hour 2 open (40,000 − 3 bps).
  // Funding settles at hour 4 (+0.01%: the short receives) and hour 12 (−0.02%: the short pays).
  // Decide flat at the close of hour 13 (38,000) → fill at hour 14 open 38,000 + 3 bps.
  const closes = [40_000, 40_000, 40_000, 40_000, 39_500, 39_500, 39_000, 39_000, 39_000, 39_000, 39_000, 39_000, 38_500, 38_000, 38_000, 38_000];
  const d = scripted(closes);
  d.funding = [
    { time: T0 + 4 * HOUR_MS, rate: 0.0001, mark: 39_800 },
    { time: T0 + 12 * HOUR_MS, rate: -0.0002, mark: null }, // falls back to the hour-12 mark open = 39,000
  ];
  const r = runFuturesBacktest(byHour({ 1: -1, 13: 0 }), d, opts(1));
  const t = r.trades[0];

  it('opens 0.002 BTC short at 1× (largest step within 90 USDT incl. fee) and closes it', () => {
    expect(r.trades).toHaveLength(1);
    expect(t.side).toBe('SHORT');
    expect(t.qty).toBe(0.002);
    expect(t.entryPrice).toBeCloseTo(40_000 * (1 - 0.0003), 6);
    expect(t.exitPrice).toBeCloseTo(38_000 * (1 + 0.0003), 6);
    expect(t.entryTime).toBe(T0 + 2 * HOUR_MS + 31_000);
  });

  it('funding: received at the positive settlement, paid at the negative one (published mark, else hour mark open)', () => {
    expect(t.fundingEvents).toBe(2);
    const exp = 0.002 * 39_800 * 0.0001 - 0.002 * 39_000 * 0.0002;
    expect(t.funding).toBeCloseTo(exp, 10);
  });

  it('net P&L = price P&L − both taker fees + funding, and the final balance matches', () => {
    const price = 0.002 * (t.entryPrice - t.exitPrice!);
    const fees = 0.002 * t.entryPrice * 0.0005 + 0.002 * t.exitPrice! * 0.0005;
    expect(t.pricePnl).toBeCloseTo(price, 9);
    expect(t.netPnl).toBeCloseTo(price - fees + t.funding, 9);
    expect(r.metrics.endEquity).toBeCloseTo(90 + t.netPnl!, 9);
    expect(r.metrics.shortPnl).toBeCloseTo(t.netPnl!, 9);
    expect(r.metrics.longPnl).toBe(0);
    expect(r.metrics.fees).toBeCloseTo(fees, 9);
    expect(r.metrics.netFunding).toBeCloseTo(t.funding, 10);
    expect(r.metrics.identityError).toBeCloseTo(0, 9);
  });

  it('the long/flat variant records the short signal as flat and never trades', () => {
    const lf = runFuturesBacktest(byHour({ 1: -1, 13: 0 }), d, opts(1, 'long_flat'));
    expect(lf.metrics.entries).toBe(0);
    expect(lf.metrics.endEquity).toBe(90);
    expect(applySides({ decide: true, target: -1, reason: 'x → short', inputs: {} }, 'long_flat').target).toBe(0);
  });
});

describe('liquidation and skips', () => {
  it('a 2× short is liquidated when the hour\'s mark HIGH reaches its liquidation price, losing the whole isolated margin', () => {
    const closes = Array(12).fill(40_000);
    const d = scripted(closes, { 6: { high: 60_000 } }); // short liq ≈ 40,000 × 1.5 / 1.025 ≈ 58,5xx
    const r = runFuturesBacktest(byHour({ 1: -1 }), d, opts(2));
    expect(r.metrics.liquidations).toBe(1);
    const t = r.trades[0];
    expect(t.exitReason).toMatch(/LIQUIDATED/);
    expect(t.netPnl).toBeCloseTo(-t.margin - t.entryFee, 9);
    expect(r.metrics.endEquity).toBeCloseTo(90 - t.margin - t.entryFee, 9);
  });

  it('an order too small for the account is recorded as skipped and nothing trades', () => {
    const d = scripted(Array(10).fill(95_000));
    const r = runFuturesBacktest(byHour({ 1: 1, 2: 1, 3: 1 }), d, opts(1));
    expect(r.metrics.entries).toBe(0);
    expect(r.metrics.skipped).toBe(3);
    expect(r.skips[0].reason).toMatch(/0.001 BTC/);
    expect(r.metrics.feasible).toBe(false);
  });
});

describe('pre-registered strategies', () => {
  it('F1 decides only at the daily close, on the sign of the 30-day return', () => {
    const n = 721 + 30;
    const bars: Bar[] = Array.from({ length: n }, (_, i) => ({ openTime: Date.UTC(2023, 0, 1) + i * HOUR_MS, open: 100, high: 100, low: 100, close: 100 - i * 0.01, volume: 1, quoteVolume: 1, takerBuyBase: 0 }));
    let end = bars.findIndex((b, i) => i >= 720 && (b.openTime + HOUR_MS) % (24 * HOUR_MS) === 0);
    const d = F1.evaluate({ perp: bars.slice(end - 720, end + 1), premium: [], position: null, now: bars[end].openTime + HOUR_MS });
    expect(d.decide).toBe(true);
    expect(d.target).toBe(-1);
    end += 1;
    expect(F1.evaluate({ perp: bars.slice(end - 720, end + 1), premium: [], position: null, now: 0 }).decide).toBe(false);
  });

  it('F2 shorts an extreme premium that has lost momentum, and exits after 72h', () => {
    const W = F2.lookbackHours;
    const perp: Bar[] = Array.from({ length: W }, (_, i) => ({ openTime: i * HOUR_MS, open: 100, high: 100, low: 100, close: i === W - 1 ? 99 : 100, volume: 1, quoteVolume: 1, takerBuyBase: 0 }));
    const premium = Array.from({ length: W }, (_, i) => (i >= W - 24 ? 0.002 : 0.0001 * Math.sin(i)));
    const d = F2.evaluate({ perp, premium, position: null, now: W * HOUR_MS });
    expect(d.target).toBe(-1);
    const held = F2.evaluate({ perp, premium, position: { side: -1, entryTime: W * HOUR_MS - 71 * HOUR_MS + 31_000 }, now: W * HOUR_MS });
    expect(held.target).toBe(-1);
    const done = F2.evaluate({ perp, premium, position: { side: -1, entryTime: W * HOUR_MS - 72 * HOUR_MS + 31_000 }, now: W * HOUR_MS });
    expect(done.target).toBe(0);
    expect(makePremRev(0.9).id).toBe('fut_premrev_p900@1');
  });
});

describe('small accounts: 20 / 50 / 90 USDT, leverage never raised', () => {
  const price = 48_086; // 0.001 BTC = 48.09 < 50 USDT minimum, so the smallest valid order is 0.002 BTC = 96.17 USDT
  const size = (capital: number, cap: number) => sizeEntry({ price, equity: capital, free: capital, cap, leverage: cap, rules: R });

  it('20 USDT cannot open at 1× or 2×: the smallest valid order exceeds the cap (exchange minimum)', () => {
    for (const cap of [1, 2]) {
      const z = size(20, cap);
      expect(z.ok).toBe(false);
      expect(z.skipKind).toBe('minimum');
      expect(z.leverage).toBe(cap);
      expect(z.qty).toBe(0);
    }
  });

  it('50 USDT: skipped at 1× (minimum), opens the 0.002 BTC minimum at 2× without raising leverage', () => {
    expect(size(50, 1).skipKind).toBe('minimum');
    const z = size(50, 2);
    expect(z.ok).toBe(true);
    expect(z.qty).toBeCloseTo(0.002, 9);
    expect(z.leverage).toBe(2);
    expect(z.margin).toBeCloseTo(48.086, 6);
  });

  it('classifies "fits the cap but cannot fund margin + fee" as margin', () => {
    // cap 2× of 48.10 equity = 96.20 ≥ 96.17 minimum order, but margin 48.086 + fee 0.048 > 48.10 free
    const z = sizeEntry({ price, equity: 48.1, free: 48.1, cap: 2, leverage: 2, rules: R });
    expect(z.ok).toBe(false);
    expect(z.skipKind).toBe('margin');
  });
});
