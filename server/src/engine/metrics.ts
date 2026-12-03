export interface EquityPoint {
  ts: number;
  equity: number;
  exposure?: number; // BTC value / equity at that point
}

export interface ClosedTrade {
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  qty: number;
  netPnl: number; // after fees, USDT
  fees: number;
  returnPct: number;
}

export interface Metrics {
  startEquity: number;
  endEquity: number;
  netReturn: number;
  cagr: number | null;
  maxDrawdown: number; // positive fraction
  currentDrawdown: number;
  sharpe: number | null; // annualized from hourly returns
  avgExposure: number | null;
  closedTrades: number;
  winRate: number | null;
  avgTradeReturn: number | null;
  fees: number;
  turnover: number | null; // traded notional / avg equity
  days: number;
}

export function drawdowns(equity: number[]): { max: number; current: number } {
  let peak = -Infinity;
  let max = 0;
  let dd = 0;
  for (const e of equity) {
    peak = Math.max(peak, e);
    dd = peak > 0 ? 1 - e / peak : 0;
    max = Math.max(max, dd);
  }
  return { max, current: dd };
}

export function computeMetrics(points: EquityPoint[], trades: ClosedTrade[], fees: number, tradedNotional: number | null): Metrics {
  const eq = points.map((p) => p.equity);
  const start = eq[0] ?? 0;
  const end = eq[eq.length - 1] ?? 0;
  const days = points.length > 1 ? (points[points.length - 1].ts - points[0].ts) / 86_400_000 : 0;
  const { max, current } = drawdowns(eq);

  const rets: number[] = [];
  for (let i = 1; i < eq.length; i++) rets.push(eq[i] / eq[i - 1] - 1);
  let sharpe: number | null = null;
  if (rets.length > 48) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1));
    const stepHours = (points[points.length - 1].ts - points[0].ts) / 3_600_000 / rets.length;
    sharpe = sd > 0 ? (mean / sd) * Math.sqrt((24 * 365) / stepHours) : null;
  }
  const exps = points.map((p) => p.exposure).filter((x): x is number => x !== undefined);
  const avgEq = eq.length ? eq.reduce((a, b) => a + b, 0) / eq.length : 0;
  return {
    startEquity: start,
    endEquity: end,
    netReturn: start ? end / start - 1 : 0,
    cagr: days >= 30 && start > 0 ? (end / start) ** (365 / days) - 1 : null,
    maxDrawdown: max,
    currentDrawdown: current,
    sharpe,
    avgExposure: exps.length ? exps.reduce((a, b) => a + b, 0) / exps.length : null,
    closedTrades: trades.length,
    winRate: trades.length ? trades.filter((t) => t.netPnl > 0).length / trades.length : null,
    avgTradeReturn: trades.length ? trades.reduce((a, t) => a + t.returnPct, 0) / trades.length : null,
    fees,
    turnover: tradedNotional !== null && avgEq > 0 ? tradedNotional / avgEq : null,
    days,
  };
}
