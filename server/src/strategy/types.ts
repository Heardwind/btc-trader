export const HOUR_MS = 3_600_000;

export interface Bar {
  openTime: number; // ms epoch, UTC
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  quoteVolume: number | null;
  takerBuyBase: number | null;
}

/** One rule a strategy checks. `met === null` means the input was unavailable. */
export interface Condition {
  key: string;
  label: string;
  met: boolean | null;
  value: number | null;
  threshold: number | null;
  op: '>' | '>=' | '<' | '<=' | 'info';
  unit?: string;
  role: 'entry' | 'filter' | 'exit';
}

export interface Position {
  qty: number;
  entryPrice: number;
  entryTime: number;
  stopPrice: number | null;
}

export interface StrategyInput {
  /** Binance BTCUSDT closed 1h bars, ascending; the last one is the bar being decided on. */
  bars: Bar[];
  /** Coinbase BTC-USD 1h bars keyed by openTime. */
  coinbase: Map<number, Bar>;
  /** Binance USD-M BTCUSDT premium index 1h bars keyed by openTime. */
  premium: Map<number, Bar>;
  position: Position | null;
  /** BTC value / equity at the decision bar's close (0 when flat). Needed by sizing strategies. */
  exposure?: number;
}

/** ENTER/EXIT = all-in / all-out. REBALANCE = move BTC share of equity to `targetExposure`. */
export type Signal = 'ENTER' | 'EXIT' | 'REBALANCE' | 'NONE';
export type StrategyAction = 'BUY' | 'SELL' | 'HOLD' | 'STAY_CASH' | 'SKIP';

export interface StrategyResult {
  signal: Signal;
  action: StrategyAction;
  reason: string;
  conditions: Condition[];
  /** For ENTER: stop to fix at entry. */
  stopPrice?: number;
  /** For REBALANCE: desired BTC value / equity, before the MAX_EXPOSURE cap. */
  targetExposure?: number;
}

export interface StrategyDef {
  id: string; // name@version
  name: string;
  version: number;
  description: string;
  params: Record<string, number | boolean | string>;
  /** How many closed bars of history evaluate() needs. */
  lookback: number;
  /**
   * How many of the most recent bars must be gap-free for a decision (default: all `lookback`).
   * Strategies built on daily closes tolerate an isolated missing hour further back and check their own inputs.
   */
  contiguousBars?: number;
  /**
   * 'daily': acts only at the 00:00 UTC daily close; the engine evaluates a missed daily close once, at the next
   * on-time bar, at the then-current price (catch-up). Default 'hourly': every bar is an independent decision.
   */
  cadence?: 'daily' | 'hourly';
  evaluate(input: StrategyInput): StrategyResult;
}
