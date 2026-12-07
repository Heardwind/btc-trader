import { isFlat } from './fill-model';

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
  fills?: number; // executed orders (buys + sells, incl. partial rebalances)
}

export interface LotFill {
  side: 'BUY' | 'SELL';
  qty: number; // BTC gross
  price: number;
  quoteQty: number; // USDT gross
  fee: number; // BTC on buys, USDT on sells (Binance convention)
  feeUsdt: number;
  ts: number;
}

/**
 * Average-cost position accounting. A round trip (ClosedTrade) runs from the first buy while flat to the
 * sell that leaves the position flat; partial rebalances in between adjust cost basis and realized P&L.
 * For a single buy and a single full sell this equals (sell proceeds after fee) - (buy cost).
 */
export class LotTracker {
  btc = 0;
  cost = 0; // remaining cost basis of the BTC held, USDT
  private realized = 0;
  private fees = 0;
  private spent = 0;
  private sold = 0;
  private bought = 0;
  private entryTime = 0;

  get avgEntryPrice(): number | null {
    return this.btc > 0 ? this.cost / this.btc : null;
  }

  apply(f: LotFill): ClosedTrade | null {
    if (f.side === 'BUY') {
      if (isFlat(this.btc, f.price)) {
        this.realized = 0;
        this.fees = 0;
        this.spent = 0;
        this.sold = 0;
        this.bought = 0;
        this.entryTime = f.ts;
        this.cost = 0; // dust from the previous lot is written off with that lot
      }
      this.cost += f.quoteQty;
      this.spent += f.quoteQty;
      this.bought += f.qty;
      this.btc += f.qty - f.fee;
      this.fees += f.feeUsdt;
      return null;
    }
    const frac = this.btc > 0 ? Math.min(1, f.qty / this.btc) : 1;
    const part = this.cost * frac;
    this.realized += f.quoteQty - f.fee - part;
    this.cost -= part;
    this.btc -= f.qty;
    this.sold += f.qty;
    this.fees += f.feeUsdt;
    if (!isFlat(this.btc, f.price) || this.spent === 0) return null;
    this.realized -= this.cost; // sub-lot dust left behind is charged to this trade
    this.cost = 0;
    const t: ClosedTrade = {
      entryTime: this.entryTime,
      exitTime: f.ts,
      entryPrice: this.spent / this.bought,
      exitPrice: f.price,
      qty: this.sold,
      netPnl: this.realized,
      fees: this.fees,
      returnPct: this.realized / this.spent,
    };
    this.spent = 0;
    return t;
  }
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
