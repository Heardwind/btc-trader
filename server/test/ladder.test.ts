import { describe, expect, it } from 'vitest';
import { runLadderBacktest } from '../src/backtest/ladder-backtest';
import { LadderLot, lotExpectedNet, lotTarget, lotTargetPrice, makeLadder } from '../src/strategy/ladder';
import { LADDERS } from '../src/strategy/registry';
import { Bar, HOUR_MS } from '../src/strategy/types';

const FEE = 10;
const SLIP = 3;
const costs = { feeBps: FEE, slipBps: SLIP };
const [A, B] = LADDERS;

/** Hourly bars from closes; each bar opens at the previous close; high/low = open/close range unless overridden. */
function series(closes: number[], over: Record<number, Partial<Bar>> = {}): Bar[] {
  return closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return { openTime: i * HOUR_MS, open: o, high: Math.max(o, c), low: Math.min(o, c), close: c, volume: 1, quoteVolume: c, takerBuyBase: 0.5, ...over[i] };
  });
}
const flat = (n: number, v = 100_000) => Array(n).fill(v);

describe('H4 ladder rules', () => {
  it('registers H4-A and H4-B with identical entries and different exits only', () => {
    const { aging: _a, ...ea } = A.ladder;
    const { aging: _b, ...eb } = B.ladder;
    expect(ea).toEqual(eb);
    expect(lotTarget(A.ladder, 500)).toBe(0.02);
    expect([0, 23.9, 24, 71.9, 72].map((h) => lotTarget(B.ladder, h))).toEqual([0.02, 0.02, 0.01, 0.01, 0]);
  });

  it('break-even target covers both fees and the exit slippage', () => {
    const lot: LadderLot = { id: 'x', level: 1, qtyNet: 0.01 * (1 - FEE / 1e4), cost: 1000, entryTime: 0, entryPrice: 100_000 };
    const p = lotTargetPrice(lot, 0, costs);
    expect(lotExpectedNet(lot, p, costs)).toBeCloseTo(0, 10);
    expect(p / 100_000 - 1).toBeGreaterThan(0.0022); // ≈ 2 fees + 3 bps
    expect(lotTargetPrice(lot, 0.02, costs)).toBeCloseTo((1000 * 1.02) / (lot.qtyNet * 0.999 * 0.9997), 6);
  });

  it('R trails the 72h high while flat and freezes once a lot is open', () => {
    const bars = series([...flat(80), 101_000, 97_900]);
    const r = A.evaluate({ bars, lots: [], state: null, usdt: 10_000, btc: 0, maxExposure: 1, costs });
    expect(r.state.reference).toBe(101_000);
    expect(r.entries.map((e) => e.level)).toEqual([1]); // 97,900 <= 0.97 x 101,000 = 97,970
    const lot: LadderLot = { id: 'l1', level: 1, qtyNet: 0.0102, cost: 1000, entryTime: bars[81].openTime + HOUR_MS, entryPrice: 97_900 };
    const st = A.settle(r.state, bars, [lot]);
    // a new 72h high later must not move R while the lot is open
    const later = series([...flat(80), 101_000, 97_900, 120_000]);
    const r2 = A.evaluate({ bars: later, lots: [lot], state: st, usdt: 9000, btc: 0.0102, maxExposure: 1, costs });
    expect(r2.state.reference).toBe(101_000);
  });

  it('a price sitting below a level for hours buys that level once', () => {
    const lv = makeLadder('t@1', 't', 1, '', { ...A.ladder, levels: 1 });
    const closes = [...flat(80), 96_500, 96_400, 96_300, 96_200, 96_100];
    const r = runLadderBacktest(lv, series([...closes, 96_100]), { startTime: 0, endTime: 1e15, capital: 10_000, feeBps: FEE, slippageBps: SLIP, maxExposure: 1 });
    expect(r.metrics.ladder.entryFills).toBe(1);
  });

  it('never trades inside a candle: a bar whose low hits a level and whose high hits the target does nothing by itself', () => {
    // bar 80: low 90,000 (below L1..L3), high 110,000, close 100,000 -> no level crossed at the close
    const bars = series([...flat(80), 100_000, 100_000], { 80: { low: 90_000, high: 110_000 } });
    const r = runLadderBacktest(A, bars, { startTime: 0, endTime: 1e15, capital: 10_000, feeBps: FEE, slippageBps: SLIP, maxExposure: 1 });
    expect(r.metrics.fills).toBe(0);
  });

  it('several armed levels can fire on one crash close, each as its own lot', () => {
    const bars = series([...flat(80), 90_500, 90_500]);
    const r = A.evaluate({ bars, lots: [], state: null, usdt: 10_000, btc: 0, maxExposure: 1, costs });
    expect(r.entries.map((e) => e.level)).toEqual([1, 2, 3]);
  });

  it('a lot sold below its level re-arms only after a close above that level', () => {
    const st = { reference: 100_000, referenceAt: 0, armed: [false, false, true] };
    const l1: LadderLot = { id: 'a', level: 1, qtyNet: 0.0103, cost: 1000, entryTime: 0, entryPrice: 97_000 };
    const bars = series([...flat(80, 95_000)]);
    // L2's lot just exited at a close of 95,000 (< L2 = 94,000? no: 95,000 > 94,000) -> re-armed
    expect(B.settle(st, bars, [l1]).armed).toEqual([false, true, true]);
    // exited at 93,000 (gap fill far below L2) -> stays disarmed
    expect(B.settle(st, series([...flat(80, 93_000)]), [l1]).armed).toEqual([false, false, true]);
  });
});

describe('H4 scenario: two lots, rebound sells only the cheaper one', () => {
  // R = 100,000. Close 96,900 -> buy L1 (fill at next open 96,900 + 3 bps).
  // Close 93,900 -> buy L2 (fill 93,900 + 3 bps). Rebound close 96,200 sells L2 only (its 2% net target
  // ≈ 96,030 after both fees and 3 bps), L1 (target ≈ 99,090) stays open.
  const closes = [...flat(80), 96_900, 96_000, 93_900, 94_500, 96_200, 96_100, 96_100];
  const bars = series(closes);
  const opts = { startTime: 0, endTime: 1e15, capital: 10_000, feeBps: FEE, slippageBps: SLIP, maxExposure: 1 };

  for (const s of [A, B]) {
    it(`${s.id}: sells L2, keeps L1, equity = USDT + open lot at market`, () => {
      const r = runLadderBacktest(s, bars, opts);
      const lots = r.lots;
      expect(lots).toHaveLength(2);
      const l1 = lots.find((l) => l.level === 1)!;
      const l2 = lots.find((l) => l.level === 2)!;
      expect(l1.entryPrice).toBeCloseTo(96_900 * 1.0003, 6);
      expect(l2.entryPrice).toBeCloseTo(93_900 * 1.0003, 6);
      expect(l2.exitTime).toBeDefined();
      expect(l1.exitTime).toBeUndefined();
      expect(l2.realizedPnl! / l2.cost).toBeGreaterThan(0.018); // filled at next open 96,200 - 3 bps
      const m = r.metrics.ladder;
      expect(m.closedLots).toBe(1);
      expect(m.openLots).toBe(1);
      expect(m.peakDeployedUsdt).toBeGreaterThan(1990);
      const last = r.points[r.points.length - 1];
      // ending equity = capital + realized + unrealized (open lot at the last close) + dust
      expect(last.equity - 10_000).toBeCloseTo(m.realizedPnl + m.unrealizedPnl + m.dustValue, 6);
      expect(m.unrealizedPnl).toBeCloseTo(l1.qtyNet * 96_100 - l1.cost, 6);
      expect(m.unrealizedPnl).toBeLessThan(0); // the remaining lot is under water and visible as such
    });
  }

  it('H4-B lowers an old lot\'s target and releases it at break-even where H4-A keeps holding', () => {
    // L1 bought at ~96,929; price drifts back to 97,300 after > 72h: above break-even (~97,150), below 2% (~99,090)
    const c = [...flat(80), 96_900, ...Array(80).fill(95_000), 97_300, 97_300, 97_300];
    const ra = runLadderBacktest(A, series(c), opts);
    const rb = runLadderBacktest(B, series(c), opts);
    expect(ra.metrics.ladder.openLots).toBe(1);
    expect(rb.metrics.ladder.closedLots).toBe(1);
    expect(rb.metrics.ladder.exitsByTarget).toEqual({ '0%': 1 });
    expect(rb.lots[0].realizedPnl).toBeGreaterThan(-1); // ~break-even after both fees and slippage
  });
});
