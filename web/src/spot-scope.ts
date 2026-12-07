/**
 * Selection of spot backtest results by starting capital. Pure (no React) so it can be unit-tested.
 *
 * Every spot strategy is backtested at several balances (90 USDT primary, 10,000 USDT for continuity). Rows,
 * benchmarks and curves on screen must all come from the selected capital; a run without a matching capital is
 * never shown in its place.
 */

export interface SpotRunLike {
  strategyId: string;
  capital: number;
  period: string;
  metrics: { endEquity: number; fills?: number; counts?: Record<string, number> };
}

/** Runs for one capital and period, best ending balance first. */
export function scopeSpotRuns<T extends SpotRunLike>(runs: readonly T[], capital: number, period: string): T[] {
  return runs.filter((r) => r.capital === capital && r.period === period).sort((a, b) => b.metrics.endEquity - a.metrics.endEquity);
}

/** BTC buy & hold curve for one capital and period (null when not available). */
export function buyHoldFor(byCapital: Record<string, Record<string, [number, number][]>> | undefined, capital: number, period: string): [number, number][] | null {
  return byCapital?.[String(capital)]?.[period] ?? null;
}

/** The capital to show: the stored choice if the server still offers it, else the server's primary capital. */
export function pickCapital(offered: readonly number[], primary: number, stored: number | null): number {
  return stored !== null && offered.includes(stored) ? stored : primary;
}

/** A run whose every order was refused (or never wanted): equity never left the starting capital. */
export const noExecutedOrders = (r: SpotRunLike) => (r.metrics.fills ?? 0) === 0;

/** Orders the strategy wanted but the exchange minimum (5 USDT / 0.00001 BTC) would have rejected. */
export const minOrderSkips = (r: SpotRunLike) => r.metrics.counts?.SKIP_MIN_ORDER ?? 0;
