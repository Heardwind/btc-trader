/**
 * Hourly perpetual-futures account simulation for one strategy variant (docs/RESEARCH.md §13).
 *
 * Per hour t (bar [t, t+1h)):
 *   1. funding settlements in [t, t+31s) apply to the position held before the fills;
 *   2. orders decided at the previous close fill at the perp OPEN at t+31s, ± slippage, taker fee on notional;
 *      the opening quantity was fixed at decision time; at fill only the funding check is redone (skip, never resize);
 *   3. later funding settlements in the hour apply to the position after the fills;
 *   4. liquidation: if the hour's adverse MARK extreme reaches the isolated liquidation price, the whole isolated
 *      margin is lost (conservative: an intra-hour touch counts even if the close recovered);
 *   5. equity = wallet + unrealized at the MARK close;
 *   6. the strategy decides at the close (except on the period's last bar, whose orders would fill outside it).
 */
import { Bar, HOUR_MS } from '../strategy/types';
import { floorTo, FuturesRules, fundingAmount, liquidationPrice, Side, Sizing, sizeEntry, SkipKind } from './rules';
import { applySides, FutStrategy, Sides, Target } from './strategies';

export const LATENCY_MS = 31_000;

export interface FundingEvent {
  time: number;
  rate: number;
  mark: number | null;
}

export interface FutData {
  perp: Bar[]; // contiguous hourly perp bars incl. warm-up
  mark: Map<number, Bar>;
  premium: Map<number, number>;
  funding: FundingEvent[]; // ascending
  spot: Bar[]; // Binance spot, for the buy & hold benchmark
}

export interface FutOptions {
  start: number;
  end: number;
  capital: number;
  cap: number;
  leverage: number;
  sides: Sides;
  rules: FuturesRules;
  slipBps: number;
}

export interface FutTrade {
  side: 'LONG' | 'SHORT';
  entryTime: number;
  entryPrice: number;
  qty: number;
  notional: number;
  margin: number;
  liqPrice: number;
  entryFee: number;
  equityAtEntry: number;
  exitTime?: number;
  exitPrice?: number;
  exitFee?: number;
  funding: number;
  fundingEvents: number;
  pricePnl?: number;
  netPnl?: number; // price P&L − both fees + funding (liquidation: −margin − entry fee)
  exitReason?: string;
  open?: boolean;
  unrealized?: number; // open at end: at the last mark close
}

export interface FutSkip {
  time: number; // decision close or fill time
  stage: 'decision' | 'fill';
  side: 'LONG' | 'SHORT';
  kind: SkipKind; // exchange minimum vs. insufficient margin
  reason: string;
  sizing: Pick<Sizing, 'price' | 'equity' | 'free' | 'capNotional' | 'fundableNotional' | 'minQtyForNotional' | 'minOrderNotional' | 'minOrderMargin'> & { qty?: number; notional?: number; margin?: number };
}

export interface FutMetrics {
  capital: number;
  endEquity: number;
  netPnl: number;
  netPct: number;
  maxDrawdownUsdt: number;
  maxDrawdownPct: number;
  longPnl: number;
  shortPnl: number;
  fees: number;
  netFunding: number;
  fundingPaid: number;
  fundingReceived: number;
  liquidations: number;
  skipped: number;
  skippedAtDecision: number;
  skippedAtFill: number;
  skippedMinimum: number; // smallest valid exchange order exceeds the exposure cap
  skippedMargin: number; // order fits the cap but free collateral cannot fund margin + fee
  entryAttempts: number; // eligible entry signals (an hourly strategy re-attempts each hour while a skipped signal persists)
  entries: number;
  longEntries: number;
  shortEntries: number;
  roundTrips: number;
  winRate: number | null;
  avgWinPct: number | null; // net P&L / equity at entry
  avgLossPct: number | null;
  avgExposure: number; // |notional at mark| / equity, time-average
  timeInMarket: number;
  peakMargin: number;
  openAtEnd: { side: 'LONG' | 'SHORT'; qty: number; entryPrice: number; unrealized: number; funding: number } | null;
  identityError: number; // end equity − (capital + Σ trade P&L incl. open) — must be ~0
  feasible: boolean; // at least one executed entry
  decisions: number;
}

export interface Benchmark {
  endEquity: number;
  netPnl: number;
  netPct: number;
  maxDrawdownUsdt: number;
  maxDrawdownPct: number;
  fees: number;
  qty: number;
  entryPrice: number;
  equity: [number, number][];
}

export interface FutResult {
  strategyId: string;
  sides: Sides;
  cap: number;
  metrics: FutMetrics;
  equity: [number, number][]; // every 6h + last
  trades: FutTrade[];
  skips: FutSkip[];
}

interface Pos {
  side: Side;
  qty: number;
  entryPrice: number;
  entryTime: number;
  margin: number;
  funding: number;
  fundingEvents: number;
  entryFee: number;
  equityAtEntry: number;
  liq: number;
}

type Pending = { kind: 'close' } | { kind: 'open'; side: Side; qty: number; sizing: Sizing };

const sideName = (s: Side) => (s > 0 ? 'LONG' : 'SHORT') as 'LONG' | 'SHORT';

export function runFuturesBacktest(s: FutStrategy, d: FutData, o: FutOptions): FutResult {
  const { rules } = o;
  const fee = rules.takerFeeRate;
  const slip = o.slipBps / 1e4;
  const perp = d.perp;
  const premiumArr = perp.map((b) => d.premium.get(b.openTime) ?? null);
  let wallet = o.capital;
  let pos: Pos | null = null;
  let pending: Pending[] = [];
  const trades: FutTrade[] = [];
  const skips: FutSkip[] = [];
  const equity: [number, number][] = [[o.start, o.capital]];
  let fees = 0;
  let fundingPaid = 0;
  let fundingReceived = 0;
  let liquidations = 0;
  let entryAttempts = 0;
  let decisions = 0;
  let peak = o.capital;
  let maxDdUsdt = 0;
  let maxDdPct = 0;
  let expSum = 0;
  let inMkt = 0;
  let hours = 0;
  let peakMargin = 0;
  let fi = 0;
  while (fi < d.funding.length && d.funding[fi].time < o.start) fi++;

  const applyFunding = (until: number, t: number) => {
    while (fi < d.funding.length && d.funding[fi].time < until) {
      const f = d.funding[fi++];
      if (!pos || f.time < o.start) continue;
      const mark = f.mark ?? d.mark.get(Math.floor(f.time / HOUR_MS) * HOUR_MS)?.open ?? perp.find((b) => b.openTime === t)!.open;
      const amt = fundingAmount(pos.side, pos.qty, mark, f.rate);
      wallet += amt;
      pos.funding += amt;
      pos.fundingEvents++;
      if (amt < 0) fundingPaid -= amt;
      else fundingReceived += amt;
      pos.liq = liquidationPrice(pos.side, pos.qty, pos.entryPrice, pos.margin + pos.funding, rules.maintMarginRate);
    }
  };
  const closePos = (price: number, time: number, reason: string) => {
    const p = pos!;
    const notional = p.qty * price;
    const exitFee = notional * fee;
    const pricePnl = p.side * p.qty * (price - p.entryPrice);
    wallet += pricePnl - exitFee;
    fees += exitFee;
    trades.push({
      side: sideName(p.side), entryTime: p.entryTime, entryPrice: p.entryPrice, qty: p.qty, notional: p.qty * p.entryPrice, margin: p.margin, liqPrice: p.liq,
      entryFee: p.entryFee, equityAtEntry: p.equityAtEntry, exitTime: time, exitPrice: price, exitFee, funding: p.funding, fundingEvents: p.fundingEvents,
      pricePnl, netPnl: pricePnl - p.entryFee - exitFee + p.funding, exitReason: reason,
    });
    pos = null;
  };
  const sizingSummary = (z: Sizing) => ({ price: z.price, equity: z.equity, free: z.free, capNotional: z.capNotional, fundableNotional: z.fundableNotional, minQtyForNotional: z.minQtyForNotional, minOrderNotional: z.minOrderNotional, minOrderMargin: z.minOrderMargin, qty: z.qty, notional: z.notional, margin: z.margin });

  const firstIdx = perp.findIndex((b) => b.openTime >= o.start);
  const lastIdx = perp.findIndex((b) => b.openTime >= o.end) - 1;
  const endIdx = lastIdx < 0 ? perp.length - 1 : lastIdx;
  for (let i = Math.max(firstIdx, s.lookbackHours - 1); i <= endIdx; i++) {
    const bar = perp[i];
    const t = bar.openTime;
    const mk = d.mark.get(t) ?? { open: bar.open, high: bar.high, low: bar.low, close: bar.close };
    // 1. funding before the fills
    applyFunding(t + LATENCY_MS, t);
    // 2. fills at the open
    const fillTime = t + LATENCY_MS;
    for (const p of pending) {
      if (p.kind === 'close') {
        if (pos) closePos(bar.open * (1 - pos.side * slip), fillTime, 'signal');
        continue;
      }
      const price = bar.open * (1 + p.side * slip);
      const notional = p.qty * price;
      const margin = notional / o.leverage;
      const openFee = notional * fee;
      const free = wallet - (pos ? pos.margin + pos.funding : 0);
      let why: string | null = null;
      let kind: SkipKind = 'margin';
      if (notional < rules.minNotional) kind = 'minimum';
      if (notional < rules.minNotional) why = `at fill ${p.qty} BTC × ${price.toFixed(1)} = ${notional.toFixed(2)} USDT < ${rules.minNotional} USDT minimum`;
      else if (margin + openFee > free + 1e-9) why = `at fill margin ${margin.toFixed(2)} + fee ${openFee.toFixed(4)} USDT > free collateral ${free.toFixed(2)} USDT`;
      if (why) {
        skips.push({ time: fillTime, stage: 'fill', side: sideName(p.side), kind, reason: why, sizing: { ...sizingSummary(p.sizing), price } });
        continue;
      }
      wallet -= openFee;
      fees += openFee;
      const liq = liquidationPrice(p.side, p.qty, price, margin, rules.maintMarginRate);
      pos = { side: p.side, qty: p.qty, entryPrice: price, entryTime: fillTime, margin, funding: 0, fundingEvents: 0, entryFee: openFee, equityAtEntry: wallet + openFee, liq };
      peakMargin = Math.max(peakMargin, margin);
    }
    pending = [];
    // 3. funding later in the hour
    applyFunding(t + HOUR_MS, t);
    // 4. liquidation on the hour's adverse mark extreme
    if (pos) {
      const p: Pos = pos;
      const adverse = p.side > 0 ? mk.low : mk.high;
      if (p.liq > 0 && (p.side > 0 ? adverse <= p.liq : adverse >= p.liq)) {
        const lost = p.margin + p.funding;
        wallet -= lost;
        liquidations++;
        trades.push({
          side: sideName(p.side), entryTime: p.entryTime, entryPrice: p.entryPrice, qty: p.qty, notional: p.qty * p.entryPrice, margin: p.margin, liqPrice: p.liq,
          entryFee: p.entryFee, equityAtEntry: p.equityAtEntry, exitTime: t + HOUR_MS, exitPrice: p.liq, exitFee: 0, funding: p.funding, fundingEvents: p.fundingEvents,
          pricePnl: -lost, netPnl: -lost - p.entryFee + p.funding, exitReason: `LIQUIDATED (mark ${p.side > 0 ? 'low' : 'high'} ${adverse.toFixed(1)} reached ${p.liq.toFixed(1)})`,
        });
        pos = null;
      }
    }
    // 5. mark to market
    const unreal = pos ? pos.side * pos.qty * (mk.close - pos.entryPrice) : 0;
    const eq = wallet + unreal;
    hours++;
    if (pos) {
      inMkt++;
      expSum += (pos.qty * mk.close) / eq;
    }
    peak = Math.max(peak, eq);
    maxDdUsdt = Math.max(maxDdUsdt, peak - eq);
    maxDdPct = Math.max(maxDdPct, 1 - eq / peak);
    const ts = t + HOUR_MS;
    if (ts % (6 * HOUR_MS) === 0 || i === endIdx) equity.push([ts, eq]);
    // 6. decide at the close
    if (i === endIdx) break;
    const window = perp.slice(i - s.lookbackHours + 1, i + 1);
    const prem = premiumArr.slice(i - s.lookbackHours + 1, i + 1);
    const raw = s.evaluate({ perp: window, premium: prem, position: pos ? { side: pos.side, entryTime: pos.entryTime } : null, now: ts });
    if (!raw.decide) continue;
    decisions++;
    const dec = applySides(raw, o.sides);
    const cur: Target = pos ? pos.side : 0;
    if (dec.target === cur) continue;
    if (pos) pending.push({ kind: 'close' });
    if (dec.target !== 0) {
      entryAttempts++;
      const side = dec.target as Side;
      // Equity and free collateral expected after any close in the same step (closing fee at this close price).
      const closeFee = pos ? pos.qty * bar.close * fee : 0;
      const eqAfter = pos ? wallet + pos.side * pos.qty * (bar.close - pos.entryPrice) - closeFee : eq;
      const z = sizeEntry({ price: bar.close, equity: eqAfter, free: eqAfter, cap: o.cap, leverage: o.leverage, rules });
      if (!z.ok) skips.push({ time: ts, stage: 'decision', side: sideName(side), kind: z.skipKind!, reason: z.reason!, sizing: sizingSummary(z) });
      else pending.push({ kind: 'open', side, qty: z.qty, sizing: z });
    }
  }

  // End of period: open position stays in equity at the last mark close.
  const lastBar = perp[endIdx];
  const lastMark = d.mark.get(lastBar.openTime)?.close ?? lastBar.close;
  const endEquity = equity[equity.length - 1][1];
  let openAtEnd: FutMetrics['openAtEnd'] = null;
  const all: FutTrade[] = [...trades];
  if (pos) {
    const p: Pos = pos;
    const unrealized = p.side * p.qty * (lastMark - p.entryPrice);
    openAtEnd = { side: sideName(p.side), qty: p.qty, entryPrice: p.entryPrice, unrealized, funding: p.funding };
    all.push({ side: sideName(p.side), entryTime: p.entryTime, entryPrice: p.entryPrice, qty: p.qty, notional: p.qty * p.entryPrice, margin: p.margin, liqPrice: p.liq, entryFee: p.entryFee, equityAtEntry: p.equityAtEntry, funding: p.funding, fundingEvents: p.fundingEvents, open: true, unrealized, netPnl: unrealized - p.entryFee + p.funding });
  }
  const sum = (side: string) => all.filter((x) => x.side === side).reduce((a, x) => a + x.netPnl!, 0);
  const closed = trades;
  const rets = closed.map((x) => x.netPnl! / x.equityAtEntry);
  const wins = rets.filter((r) => r > 0);
  const losses = rets.filter((r) => r <= 0);
  const longPnl = sum('LONG');
  const shortPnl = sum('SHORT');
  const metrics: FutMetrics = {
    capital: o.capital,
    endEquity,
    netPnl: endEquity - o.capital,
    netPct: endEquity / o.capital - 1,
    maxDrawdownUsdt: maxDdUsdt,
    maxDrawdownPct: maxDdPct,
    longPnl,
    shortPnl,
    fees,
    netFunding: fundingReceived - fundingPaid,
    fundingPaid,
    fundingReceived,
    liquidations,
    skipped: skips.length,
    skippedAtDecision: skips.filter((x) => x.stage === 'decision').length,
    skippedAtFill: skips.filter((x) => x.stage === 'fill').length,
    skippedMinimum: skips.filter((x) => x.kind === 'minimum').length,
    skippedMargin: skips.filter((x) => x.kind === 'margin').length,
    entryAttempts,
    entries: all.length,
    longEntries: all.filter((x) => x.side === 'LONG').length,
    shortEntries: all.filter((x) => x.side === 'SHORT').length,
    roundTrips: closed.length,
    winRate: closed.length ? wins.length / closed.length : null,
    avgWinPct: wins.length ? wins.reduce((a, b) => a + b, 0) / wins.length : null,
    avgLossPct: losses.length ? losses.reduce((a, b) => a + b, 0) / losses.length : null,
    avgExposure: hours ? expSum / hours : 0,
    timeInMarket: hours ? inMkt / hours : 0,
    peakMargin,
    openAtEnd,
    identityError: endEquity - (o.capital + longPnl + shortPnl),
    feasible: all.length > 0,
    decisions,
  };
  return { strategyId: s.id, sides: o.sides, cap: o.cap, metrics, equity, trades: all, skips };
}

/** The starting capital in spot BTC, bought at the period's first hourly open (spot fee + slippage, spot step), marked at spot closes. */
export function spotBuyHold(spot: Bar[], o: { start: number; end: number; capital: number; feeBps: number; slipBps: number }): Benchmark {
  const bars = spot.filter((b) => b.openTime >= o.start && b.openTime < o.end);
  const px = bars[0].open * (1 + o.slipBps / 1e4);
  const qty = floorTo(o.capital / px, 0.00001);
  const feeBtc = (qty * o.feeBps) / 1e4;
  const held = qty - feeBtc;
  const cash = o.capital - qty * px;
  let peak = o.capital;
  let ddU = 0;
  let ddP = 0;
  const eq: [number, number][] = [[o.start, o.capital]];
  for (const b of bars) {
    const e = cash + held * b.close;
    peak = Math.max(peak, e);
    ddU = Math.max(ddU, peak - e);
    ddP = Math.max(ddP, 1 - e / peak);
    if ((b.openTime + HOUR_MS) % (6 * HOUR_MS) === 0) eq.push([b.openTime + HOUR_MS, e]);
  }
  const end = cash + held * bars[bars.length - 1].close;
  eq.push([bars[bars.length - 1].openTime + HOUR_MS, end]);
  return { endEquity: end, netPnl: end - o.capital, netPct: end / o.capital - 1, maxDrawdownUsdt: ddU, maxDrawdownPct: ddP, fees: feeBtc * px, qty: held, entryPrice: px, equity: eq };
}
