import { describe, expect, it } from 'vitest';
import { hmacSignature } from '../src/live/binance-spot';
import { checkLimitOrder, decimals, floorToStep, parseSymbol, roundToTick } from '../src/live/filters';
import { planAllocation, PlanInput } from '../src/live/live-planner';
import { SIM_SYMBOLS } from '../src/live/sim-exchange';
import { standingTarget } from '../src/live/allocation';
import { Bar, HOUR_MS } from '../src/strategy/types';

const rules = new Map(SIM_SYMBOLS.map((s) => [s.symbol, parseSymbol(s)]));
const tickers = new Map([
  ['BTCUSDT', { bid: 49_999, ask: 50_001 }],
  ['BTCUSDC', { bid: 49_995, ask: 50_005 }],
  ['USDCUSDT', { bid: 0.9999, ask: 1.0001 }],
]);
const base = (o: Partial<PlanInput>): PlanInput => ({
  holdings: [], scope: 'dedicated', allowlist: [], rules, tickers, targetShare: 1, rebalance: true, minGap: 0, maxExposure: 1, feeRate: 0.001, maxSlippageBps: 25, buyBlocked: null, ...o,
});

describe('Binance request signing', () => {
  it('HMAC-SHA256 matches the example in the official rest-api.md', () => {
    const payload = 'symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559';
    expect(hmacSignature('NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j', payload)).toBe('c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71');
  });
});

describe('exchange filters', () => {
  it('formats quantities and prices exactly on the step / tick grid', () => {
    expect(decimals('0.00001000')).toBe(5);
    expect(decimals('1.00000000')).toBe(0);
    expect(floorToStep(0.30961805999999986, '0.00001000')).toBe('0.30961');
    expect(floorToStep(0.3, '0.00001000')).toBe('0.30000'); // float noise must not drop a step
    expect(floorToStep(10.9, '1.00000000')).toBe('10');
    expect(roundToTick(48_578.574, '0.01000000', 'up')).toBe('48578.58');
    expect(roundToTick(48_578.574, '0.01000000', 'down')).toBe('48578.57');
  });
  it('rejects orders below the NOTIONAL minimum and outside PERCENT_PRICE_BY_SIDE', () => {
    const r = rules.get('BTCUSDT')!;
    expect(checkLimitOrder(r, 'BUY', '0.00009', '50000.00', 50_000)).toEqual({ ok: false, reason: 'notional 4.50 USDT below the 5 minimum' });
    expect(checkLimitOrder(r, 'BUY', '0.00011', '50000.00', 50_000).ok).toBe(true);
    expect(checkLimitOrder(r, 'BUY', '0.00011', '50000.00', 5_000).ok).toBe(false);
  });
});

describe('allocation planner', () => {
  it('zero balance: waits for a deposit', () => {
    const p = planAllocation(base({}));
    expect(p.legs).toEqual([]);
    expect(p.waitingFor).toMatch(/deposit/);
  });
  it('target cash: a USDT top-up stays in USDT', () => {
    const p = planAllocation(base({ holdings: [{ asset: 'USDT', free: 500, locked: 0 }], targetShare: 0 }));
    expect(p.legs).toEqual([]);
  });
  it('60 % target: invests toward 60 % of the UPDATED equity, never sells and rebuys BTC', () => {
    const p = planAllocation(base({ holdings: [{ asset: 'USDT', free: 1000, locked: 0 }, { asset: 'BTC', free: 0.01, locked: 0 }], targetShare: 0.6 }));
    // equity = 1000 + 500 = 1500 → BTC 900 → buy ≈ 400
    expect(p.legs).toHaveLength(1);
    expect(p.legs[0]).toMatchObject({ symbol: 'BTCUSDT', side: 'BUY' });
    expect(p.legs[0].estNotionalUsdt).toBeGreaterThan(395);
    expect(p.legs[0].estNotionalUsdt).toBeLessThan(401);
  });
  it('USDC deposit: direct BTCUSDC for the BTC needed, the rest USDC → USDT; no BTCUSDT leg in the same cycle', () => {
    const p = planAllocation(base({ holdings: [{ asset: 'USDC', free: 100, locked: 0 }], targetShare: 0.6 }));
    expect(p.legs.map((l) => `${l.symbol} ${l.side}`)).toEqual(['BTCUSDC BUY', 'USDCUSDT SELL']);
    expect(Number(p.legs[1].quantity)).toBe(40);
  });
  it('below-minimum leftovers are dust, locked and unsupported assets stay visible with a reason', () => {
    const p = planAllocation(base({ holdings: [{ asset: 'USDT', free: 100, locked: 0 }, { asset: 'USDC', free: 0.4, locked: 0 }, { asset: 'XYZ', free: 7, locked: 0 }, { asset: 'BTC', free: 0, locked: 0.001 }] }));
    const st = Object.fromEntries(p.assets.map((a) => [a.asset, a.status]));
    expect(st).toEqual({ USDT: 'core', USDC: 'dust', XYZ: 'unsupported', BTC: 'core' });
    expect(p.assets.find((a) => a.asset === 'BTC')!.note).toMatch(/locked/);
  });
  it('allowlist scope: assets outside the list are not managed and not counted', () => {
    const p = planAllocation(base({ scope: 'allowlist', allowlist: ['BTC', 'USDT'], holdings: [{ asset: 'USDT', free: 100, locked: 0 }, { asset: 'USDC', free: 1000, locked: 0 }], targetShare: 0 }));
    expect(p.equityUsdt).toBeCloseTo(100);
    expect(p.assets.find((a) => a.asset === 'USDC')!.status).toBe('unmanaged');
    expect(p.legs).toEqual([]);
  });
  it('a daily-loss block stops buys but reports why', () => {
    const p = planAllocation(base({ holdings: [{ asset: 'USDT', free: 100, locked: 0 }], buyBlocked: 'daily loss limit' }));
    expect(p.legs).toEqual([]);
    expect(p.skipped[0].reason).toBe('daily loss limit');
  });
  it('band: inside the band no trade at the daily close', () => {
    const p = planAllocation(base({ holdings: [{ asset: 'USDT', free: 450, locked: 0 }, { asset: 'BTC', free: 0.011, locked: 0 }], targetShare: 0.6, minGap: 0.1 }));
    expect(p.legs).toEqual([]);
    expect(p.waitingFor).toMatch(/within 10 points/);
  });
});

describe('standing target (same frozen evaluate() as the backtest)', () => {
  const series = (closes: number[]): Bar[] => {
    const out: Bar[] = [];
    const t0 = Date.UTC(2026, 0, 1);
    closes.forEach((c, d) => {
      for (let h = 0; h < 24; h++) out.push({ openTime: t0 + (d * 24 + h) * HOUR_MS, open: c, high: c, low: c, close: c * (1 + ((h % 2) - 0.5) * 0.004), volume: 1, quoteVolume: c, takerBuyBase: 0.5 });
    });
    return out;
  };
  it('H2: above the 100-day SMA → 100 %, below → 0 %, missing history → unknown', () => {
    const up = series(Array.from({ length: 120 }, (_, i) => 50_000 + i * 100));
    const dc = up[up.length - 1].openTime;
    expect(standingTarget('trend_sma100d@1', up, dc).share).toBe(1);
    const down = series(Array.from({ length: 120 }, (_, i) => 60_000 - i * 100));
    expect(standingTarget('trend_sma100d@1', down, down[down.length - 1].openTime).share).toBe(0);
    const short = series(Array.from({ length: 50 }, () => 50_000));
    expect(standingTarget('trend_sma100d@1', short, short[short.length - 1].openTime).share).toBeNull();
  });
  it('H3: min(100 %, 50 % / vol)', () => {
    const b = series(Array.from({ length: 40 }, () => 50_000));
    const t = standingTarget('voltarget_50@1', b, b[b.length - 1].openTime);
    expect(t.share).not.toBeNull();
    expect(t.band).toBe(0.1);
  });
  it('refuses unregistered ids and gives ladders no standing target (they decide from lots)', () => {
    expect(() => standingTarget('breakout_20d@1', [], 0)).toThrow(/not a registered Spot strategy/);
    expect(() => standingTarget('ladder_fixed2@1', [], 0)).toThrow(/lot ladder/);
  });
});
