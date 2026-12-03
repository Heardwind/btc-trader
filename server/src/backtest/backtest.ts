import { floorStep, settle } from '../engine/fill-model';
import { ClosedTrade, computeMetrics, EquityPoint, Metrics } from '../engine/metrics';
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
  benchmarks: { buyHold: number; exposureMatched: number | null; cash: 0 };
  counts: Record<string, number>;
}

/**
 * Fill model (backtest): a decision made at the close of bar i is filled at the OPEN of bar i+1
 * (first price observable after the decision), worsened by `slippageBps`, plus taker fee.
 * Stops/exits are evaluated only on hourly closes, so intrabar ordering is never assumed.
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
  let entrySpent = 0;
  let entryFees = 0;
  let fees = 0;
  let notional = 0;
  const points: EquityPoint[] = [];
  const trades: ClosedTrade[] = [];
  const counts: Record<string, number> = {};
  let firstClose: number | null = null;
  let lastClose = 0;

  for (let i = s.lookback - 1; i < bars.length - 1; i++) {
    const bar = bars[i];
    if (bar.openTime < o.startTime || bar.openTime >= o.endTime) continue;
    firstClose ??= bar.close;
    lastClose = bar.close;

    const window = bars.slice(i - s.lookback + 1, i + 1);
    const contiguous = window[window.length - 1].openTime - window[0].openTime === (s.lookback - 1) * HOUR_MS;
    let action = 'GAP';
    if (contiguous) {
      const r = s.evaluate({ bars: window, coinbase, premium, position: pos });
      action = r.action;
      const next = bars[i + 1];
      if (next.openTime === bar.openTime + HOUR_MS) {
        if (r.signal === 'ENTER' && !pos) {
          const px = next.open * (1 + o.slippageBps / 1e4);
          const qty = floorStep((usdt * o.maxExposure) / px);
          if (qty > 0) {
            const f = settle('BUY', qty, px, o.feeBps);
            usdt += f.usdtDelta;
            btc += f.btcDelta;
            fees += f.feeUsdt;
            notional += f.quoteQty;
            entrySpent = f.quoteQty;
            entryFees = f.feeUsdt;
            pos = { qty: btc, entryPrice: px, entryTime: next.openTime, stopPrice: r.stopPrice ?? null };
          }
        } else if (r.signal === 'EXIT' && pos) {
          const px = next.open * (1 - o.slippageBps / 1e4);
          const f = settle('SELL', floorStep(btc), px, o.feeBps);
          usdt += f.usdtDelta;
          btc += f.btcDelta;
          fees += f.feeUsdt;
          notional += f.quoteQty;
          const netPnl = f.usdtDelta - entrySpent;
          trades.push({ entryTime: pos.entryTime, exitTime: next.openTime, entryPrice: pos.entryPrice, exitPrice: px, qty: f.qty, netPnl, fees: entryFees + f.feeUsdt, returnPct: netPnl / entrySpent });
          pos = null; // sub-step BTC dust remains and is still marked to market
        }
      } else action = 'GAP';
    }
    counts[action] = (counts[action] ?? 0) + 1;
    const equity = usdt + btc * bar.close;
    points.push({ ts: bar.openTime + HOUR_MS, equity, exposure: (btc * bar.close) / equity });
  }

  const metrics = computeMetrics(points, trades, fees, notional);
  // Exposure-matched benchmark: constant-fraction BTC allocation (rebalanced hourly, no costs) at the
  // strategy's average exposure. Tells us whether timing beats simply holding less BTC.
  let em: number | null = null;
  if (metrics.avgExposure !== null) {
    let e = 1;
    let prev: number | null = null;
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      if (b.openTime < o.startTime || b.openTime >= o.endTime) continue;
      if (prev !== null) e *= 1 + metrics.avgExposure * (b.close / prev - 1);
      prev = b.close;
    }
    em = e - 1;
  }
  return {
    strategyId: s.id,
    points,
    trades,
    metrics,
    benchmarks: { buyHold: firstClose ? lastClose / firstClose - 1 : 0, exposureMatched: em, cash: 0 },
    counts,
  };
}
