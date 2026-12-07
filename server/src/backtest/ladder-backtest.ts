import { floorStep, MIN_NOTIONAL, settle } from '../engine/fill-model';
import { ClosedTrade, computeMetrics, EquityPoint, Metrics } from '../engine/metrics';
import { LadderDef, LadderLot, LadderState } from '../strategy/ladder';
import { Bar, HOUR_MS } from '../strategy/types';
import { BacktestOptions, Benchmarks, computeBenchmarks } from './backtest';

export interface LotRecord extends LadderLot {
  qtyGross: number;
  entryFeeUsdt: number;
  exitTime?: number;
  exitPrice?: number;
  exitQty?: number;
  proceeds?: number; // USDT received after the sell fee
  exitFeeUsdt?: number;
  realizedPnl?: number;
  exitTargetPct?: number;
  holdHours?: number;
}

export interface LadderMetrics {
  closedLots: number;
  openLots: number;
  avgHoldHoursClosed: number | null;
  medianHoldHoursClosed: number | null;
  oldestOpenAgeHours: number | null;
  peakDeployedUsdt: number; // max cost of simultaneously open lots
  avgDeployedUsdt: number; // time-average cost of open lots
  lotHoursPerClosedLot: number | null; // cost-weighted hours (in 1,000 USDT-hours) per closed lot
  realizedPnl: number; // closed lots: proceeds - cost, after both fees and slippage
  unrealizedPnl: number; // open lots at the last close: market value - cost (exit fee not deducted)
  dustValue: number; // step-size BTC remainders left after sales, at the last close
  winRateClosed: number | null;
  exitsByTarget: Record<string, number>; // closed lots by the target in force at exit
  entryFills: number;
  exitFills: number;
}

export interface LadderBacktestResult {
  strategyId: string;
  points: EquityPoint[];
  trades: ClosedTrade[];
  metrics: Metrics & { ladder: LadderMetrics };
  benchmarks: Benchmarks;
  counts: Record<string, number>;
  lots: LotRecord[];
}

/**
 * Hourly-close ladder simulation. A decision at the close of bar i fills at the OPEN of bar i+1 with
 * adverse slippage and the taker fee (the same model as every other backtest here); bar highs and lows are
 * never used, so a candle cannot produce an assumed buy-then-sell. Each lot is tracked on its own; open
 * lots stay in equity at the hourly close, including the last bar of the period.
 */
export function runLadderBacktest(s: LadderDef, bars: Bar[], o: BacktestOptions): LadderBacktestResult {
  let usdt = o.capital;
  let btc = 0;
  let fees = 0;
  let notional = 0;
  let fills = 0;
  let state: LadderState | null = null;
  let seq = 0;
  const open: LotRecord[] = [];
  const closed: LotRecord[] = [];
  const trades: ClosedTrade[] = [];
  const counts: Record<string, number> = {};
  const points: EquityPoint[] = [{ ts: o.startTime, equity: o.capital, exposure: 0 }];
  let peakDeployed = 0;
  let deployedSum = 0;
  let deployedN = 0;
  let entryFills = 0;
  let exitFills = 0;
  const costs = { feeBps: o.feeBps, slipBps: o.slippageBps };

  for (let i = s.lookback - 1; i < bars.length - 1; i++) {
    const bar = bars[i];
    if (bar.openTime < o.startTime || bar.openTime >= o.endTime) continue;
    const window = bars.slice(i - s.lookback + 1, i + 1);
    const next = bars[i + 1];
    let action = 'GAP';
    if (bar.openTime - bars[i - 1].openTime === HOUR_MS && next.openTime === bar.openTime + HOUR_MS) {
      const r = s.evaluate({ bars: window, lots: open, state, usdt, btc, maxExposure: o.maxExposure, costs });
      action = r.action;
      // Exits (each lot independently), then entries; all at the next open.
      for (const e of r.exits) {
        const k = open.findIndex((l) => l.id === e.lotId);
        const lot = open[k];
        const px = next.open * (1 - o.slippageBps / 1e4);
        if (floorStep(lot.qtyNet) * px < MIN_NOTIONAL) {
          counts.SKIP_MIN_ORDER = (counts.SKIP_MIN_ORDER ?? 0) + 1; // exchange minimum: the lot stays open
          continue;
        }
        const f = settle('SELL', floorStep(lot.qtyNet), px, o.feeBps);
        usdt += f.usdtDelta;
        btc += f.btcDelta;
        fees += f.feeUsdt;
        notional += f.quoteQty;
        fills++;
        exitFills++;
        const rec: LotRecord = { ...lot, exitTime: next.openTime, exitPrice: px, exitQty: f.qty, proceeds: f.usdtDelta, exitFeeUsdt: f.feeUsdt, realizedPnl: f.usdtDelta - lot.cost, exitTargetPct: e.targetPct, holdHours: (next.openTime - lot.entryTime) / HOUR_MS };
        closed.push(rec);
        trades.push({ entryTime: lot.entryTime, exitTime: next.openTime, entryPrice: lot.entryPrice, exitPrice: px, qty: f.qty, netPnl: rec.realizedPnl!, fees: lot.entryFeeUsdt + f.feeUsdt, returnPct: rec.realizedPnl! / lot.cost });
        open.splice(k, 1);
      }
      for (const e of r.entries) {
        const px = next.open * (1 + o.slippageBps / 1e4);
        const qty = floorStep(Math.min(e.budgetUsdt, usdt) / px);
        if (qty * px < MIN_NOTIONAL) {
          counts.SKIP_MIN_ORDER = (counts.SKIP_MIN_ORDER ?? 0) + 1; // exchange minimum (or no USDT): not sent
          continue;
        }
        const f = settle('BUY', qty, px, o.feeBps);
        usdt += f.usdtDelta;
        btc += f.btcDelta;
        fees += f.feeUsdt;
        notional += f.quoteQty;
        fills++;
        entryFills++;
        open.push({ id: `bt-${++seq}`, level: e.level, qtyNet: f.btcDelta, cost: f.quoteQty, entryTime: next.openTime, entryPrice: px, qtyGross: qty, entryFeeUsdt: f.feeUsdt });
      }
      state = s.settle(r.state, window, open);
    }
    counts[action] = (counts[action] ?? 0) + 1;
    const deployed = open.reduce((a, l) => a + l.cost, 0);
    peakDeployed = Math.max(peakDeployed, deployed);
    deployedSum += deployed;
    deployedN++;
    const equity = usdt + btc * bar.close;
    points.push({ ts: bar.openTime + HOUR_MS, equity, exposure: (btc * bar.close) / equity });
  }

  // Mark-to-market at the last close inside the period.
  const inPeriod = bars.filter((b) => b.openTime >= o.startTime && b.openTime < o.endTime);
  const last = inPeriod[inPeriod.length - 1];
  const endTs = last.openTime + HOUR_MS;
  const openBtc = open.reduce((a, l) => a + l.qtyNet, 0);
  const holds = closed.map((l) => l.holdHours!).sort((a, b) => a - b);
  const exitsByTarget: Record<string, number> = {};
  for (const l of closed) exitsByTarget[`${(l.exitTargetPct! * 100).toFixed(0)}%`] = (exitsByTarget[`${(l.exitTargetPct! * 100).toFixed(0)}%`] ?? 0) + 1;
  const ladder: LadderMetrics = {
    closedLots: closed.length,
    openLots: open.length,
    avgHoldHoursClosed: holds.length ? holds.reduce((a, b) => a + b, 0) / holds.length : null,
    medianHoldHoursClosed: holds.length ? holds[Math.floor((holds.length - 1) / 2)] / 2 + holds[Math.ceil((holds.length - 1) / 2)] / 2 : null,
    oldestOpenAgeHours: open.length ? (endTs - Math.min(...open.map((l) => l.entryTime))) / HOUR_MS : null,
    peakDeployedUsdt: peakDeployed,
    avgDeployedUsdt: deployedN ? deployedSum / deployedN : 0,
    lotHoursPerClosedLot: closed.length ? closed.reduce((a, l) => a + (l.cost / 1000) * l.holdHours!, 0) / closed.length : null,
    realizedPnl: closed.reduce((a, l) => a + l.realizedPnl!, 0),
    unrealizedPnl: open.reduce((a, l) => a + l.qtyNet * last.close - l.cost, 0),
    dustValue: (btc - openBtc) * last.close,
    winRateClosed: closed.length ? closed.filter((l) => l.realizedPnl! > 0).length / closed.length : null,
    exitsByTarget,
    entryFills,
    exitFills,
  };
  const base = computeMetrics(points, trades, fees, notional);
  return {
    strategyId: s.id,
    points,
    trades,
    metrics: { ...base, fills, ladder },
    benchmarks: computeBenchmarks(bars, o, base.avgExposure),
    counts,
    lots: [...closed, ...open],
  };
}
