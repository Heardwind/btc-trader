import { floorStep, isFlat, MIN_NOTIONAL, settle } from '../engine/fill-model';
import { planSpotOrder } from '../engine/planner';
import { ClosedTrade, computeMetrics, drawdowns, EquityPoint, LotTracker, Metrics } from '../engine/metrics';
import { Bar, HOUR_MS, Position, StrategyDef } from '../strategy/types';

export interface BacktestOptions {
  startTime: number;
  endTime: number; // exclusive, by bar openTime
  capital: number;
  feeBps: number;
  slippageBps: number; // applied adversely to next-bar open
  maxExposure: number;
}

export interface BacktestResult {
  strategyId: string;
  points: EquityPoint[];
  trades: ClosedTrade[];
  metrics: Metrics;
  benchmarks: { buyHold: number; buyHoldMaxDrawdown: number; exposureMatched: number | null; exposureMatchedMaxDrawdown: number | null; cash: 0 };
  counts: Record<string, number>;
  /** Every executed order, in time order (record only; no effect on the simulation). */
  fillLog: { ts: number; side: 'BUY' | 'SELL'; qty: number; price: number; quoteQty: number; feeUsdt: number; btcAfter: number; usdtAfter: number }[];
}

/**
 * Fill model (backtest): a decision made at the close of bar i is filled at the OPEN of bar i+1
 * (first price observable after the decision), worsened by `slippageBps`, plus taker fee.
 * Stops/exits are evaluated only on hourly closes, so intrabar ordering is never assumed.
 * REBALANCE moves the BTC share of equity (valued at the decision close) to the target, same fill rule.
 */
export function runBacktest(
  s: StrategyDef,
  bars: Bar[],
  coinbase: Map<number, Bar>,
  premium: Map<number, Bar>,
  o: BacktestOptions,
): BacktestResult {
  let usdt = o.capital;
  let btc = 0;
  let pos: Position | null = null;
  let fees = 0;
  let notional = 0;
  let fills = 0;
  const lot = new LotTracker();
  // Equity starts at exactly the starting capital at the period start, so "what 10,000 became" is literal.
  const points: EquityPoint[] = [{ ts: o.startTime, equity: o.capital, exposure: 0 }];
  const trades: ClosedTrade[] = [];
  const counts: Record<string, number> = {};
  const fillLog: BacktestResult['fillLog'] = [];
  const need = s.contiguousBars ?? s.lookback;
  // Exchange filters (Binance BTCUSDT spot): quantity floored to the 0.00001 BTC step, notional >= 5 USDT.
  // An order that fails them is not sent; it is counted so small accounts show what they could not do.
  const skipMin = () => {
    counts.SKIP_MIN_ORDER = (counts.SKIP_MIN_ORDER ?? 0) + 1;
  };

  const fill = (side: 'BUY' | 'SELL', qty: number, px: number, ts: number) => {
    const f = settle(side, qty, px, o.feeBps);
    usdt += f.usdtDelta;
    btc += f.btcDelta;
    fees += f.feeUsdt;
    notional += f.quoteQty;
    fills++;
    fillLog.push({ ts, side, qty: f.qty, price: px, quoteQty: f.quoteQty, feeUsdt: f.feeUsdt, btcAfter: btc, usdtAfter: usdt });
    const t = lot.apply({ side, qty: f.qty, price: px, quoteQty: f.quoteQty, fee: f.fee, feeUsdt: f.feeUsdt, ts });
    if (t) trades.push(t);
    return f;
  };

  for (let i = s.lookback - 1; i < bars.length - 1; i++) {
    const bar = bars[i];
    if (bar.openTime < o.startTime || bar.openTime >= o.endTime) continue;

    const window = bars.slice(i - s.lookback + 1, i + 1);
    const recent = window.slice(-need);
    const contiguous = recent[recent.length - 1].openTime - recent[0].openTime === (need - 1) * HOUR_MS;
    let action = 'GAP';
    if (contiguous) {
      const exposure = usdt + btc * bar.close > 0 ? (btc * bar.close) / (usdt + btc * bar.close) : 0;
      const r = s.evaluate({ bars: window, coinbase, premium, position: pos, exposure });
      action = r.action;
      const next = bars[i + 1];
      if (next.openTime === bar.openTime + HOUR_MS) {
        // Sizing is shared with the paper engine (planSpotOrder); fills happen at the next open with slippage.
        const plan = (r.signal === 'ENTER' && pos) || (r.signal === 'EXIT' && !pos) ? null : planSpotOrder(r, { usdt, btc }, bar.close, o.maxExposure);
        let buyPx: number | null = null;
        if (plan?.side === 'BUY') {
          const px = next.open * (1 + o.slippageBps / 1e4);
          const qty = floorStep(plan.budgetUsdt / px);
          if (qty * px >= MIN_NOTIONAL) {
            fill('BUY', qty, px, next.openTime);
            buyPx = px;
          } else skipMin();
        } else if (plan?.side === 'SELL') {
          const px = next.open * (1 - o.slippageBps / 1e4);
          if (plan.qty * px >= MIN_NOTIONAL) fill('SELL', plan.qty, px, next.openTime);
          else skipMin(); // an unsellable remainder is dust: kept and marked to market
        }
        if (plan && r.signal === 'ENTER' && buyPx !== null) {
          pos = { qty: btc, entryPrice: buyPx, entryTime: next.openTime, stopPrice: r.stopPrice ?? null };
        } else if (plan && r.signal === 'EXIT') {
          pos = null; // sub-step BTC dust remains and is still marked to market
        } else if (plan && r.signal === 'REBALANCE') {
          pos = isFlat(btc, bar.close) ? null : { qty: btc, entryPrice: lot.avgEntryPrice ?? next.open, entryTime: (pos as Position | null)?.entryTime ?? next.openTime, stopPrice: null };
        }
      } else action = 'GAP';
    }
    counts[action] = (counts[action] ?? 0) + 1;
    const equity = usdt + btc * bar.close;
    points.push({ ts: bar.openTime + HOUR_MS, equity, exposure: (btc * bar.close) / equity });
  }

  const metrics: Metrics = { ...computeMetrics(points, trades, fees, notional), fills };
  const benchmarks = computeBenchmarks(bars, o, metrics.avgExposure);
  return {
    strategyId: s.id,
    points,
    trades,
    metrics,
    benchmarks,
    counts,
    fillLog,
  };
}


export type Benchmarks = BacktestResult['benchmarks'];

/**
 * Benchmarks over [startTime, endTime) on the same bars. Neither pays fees or slippage (disclosed):
 * buy & hold = first to last hourly close; exposure-matched = constant fraction `avgExposure` of equity in
 * BTC, rebalanced hourly. Beating exposure-matched shows timing/sizing skill beyond holding less BTC.
 */
export function computeBenchmarks(bars: Bar[], o: Pick<BacktestOptions, 'startTime' | 'endTime'>, avgExposure: number | null): Benchmarks {
  const inPeriod = bars.filter((b) => b.openTime >= o.startTime && b.openTime < o.endTime);
  const closes = inPeriod.map((b) => b.close);
  let em: number | null = null;
  let emDd: number | null = null;
  if (avgExposure !== null && closes.length) {
    let e = 1;
    const curve: number[] = [1];
    for (let i = 1; i < closes.length; i++) {
      e *= 1 + avgExposure * (closes[i] / closes[i - 1] - 1);
      curve.push(e);
    }
    em = e - 1;
    emDd = drawdowns(curve).max;
  }
  return {
    buyHold: closes.length ? closes[closes.length - 1] / closes[0] - 1 : 0,
    buyHoldMaxDrawdown: drawdowns(closes).max,
    exposureMatched: em,
    exposureMatchedMaxDrawdown: emDd,
    cash: 0,
  };
}
