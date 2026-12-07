/**
 * Selection of futures backtest results by starting capital. Pure (no React) so it can be unit-tested.
 *
 * Runs at 20, 50 and 90 USDT share strategy, sides, cap and period; every lookup must also match the capital,
 * otherwise the first stored run (20 USDT) silently answers for every account size.
 */

export const FUT_CAPITAL_OPTIONS = [20, 50, 90] as const;
export const DEFAULT_FUT_CAPITAL = 90;

export interface RunKey {
  capital: number;
  period: string;
  kind: string;
  strategyId: string;
  sides: string;
  cap: number;
}

export interface ScopedRunLike {
  capital?: number | null;
  period: string;
  kind: string;
  strategyId: string;
  sides: string;
  cap: number;
  metrics: { entries: number; endEquity: number };
}

/** Runs for one starting capital (and optionally one period and kind). Runs without a capital are excluded. */
export function scopeRuns<T extends ScopedRunLike>(runs: readonly T[], capital: number, period?: string, kind?: string): T[] {
  return runs.filter((r) => r.capital === capital && (period === undefined || r.period === period) && (kind === undefined || r.kind === kind));
}

/** The single run matching every key field, or null (shown as "unavailable"). */
export function findRun<T extends ScopedRunLike>(runs: readonly T[], k: RunKey): T | null {
  const hits = runs.filter((r) => r.capital === k.capital && r.period === k.period && r.kind === k.kind && r.strategyId === k.strategyId && r.sides === k.sides && r.cap === k.cap);
  if (hits.length > 1) console.warn(`futures backtests: ${hits.length} runs for one key`, k);
  return hits[hits.length - 1] ?? null; // newest stored run wins if a key was ever duplicated
}

/** Benchmark (spot buy & hold of the same capital) for one capital and period, or null when not available. */
export function benchFor<B>(byCapital: Record<string, Record<string, B>> | undefined, capital: number, period: string): B | null {
  return byCapital?.[String(capital)]?.[period] ?? null;
}

/** A run with no executed entry: equity never left the starting capital. */
export const noFeasibleTrades = (r: ScopedRunLike) => r.metrics.entries === 0;
