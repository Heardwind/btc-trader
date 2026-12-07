import { DAY_MS, isDailyCloseBar } from '../strategy/daily';
import { getStrategy } from '../strategy/registry';
import { Bar, HOUR_MS, StrategyDef } from '../strategy/types';

/**
 * Shared strategy logic → target allocation. The live execution layer asks "what BTC share should the managed
 * account hold now?" and turns the answer into orders for the actual account. The answer is computed by the SAME
 * frozen `evaluate()` used in the backtest and paper engine, on the window ending at the latest completed UTC daily
 * close, so the live target can never disagree with what the backtest would have done at that close.
 *
 *  - H2 trend_sma100d@1: 100 % BTC if the daily close is above its 100-day SMA, else 0 %. Unknown (SMA incomplete):
 *    keep the current allocation.
 *  - H3 voltarget_50@1:  min(100 %, 50 % / 30-day realized vol). Re-balanced at a daily close only when the gap is
 *    at least the 10-point band, or after a deposit/withdrawal (new money is invested at the current target).
 */

export const LIVE_STRATEGIES = ['trend_sma100d@1', 'voltarget_50@1'];

export interface StandingTarget {
  strategyId: string;
  /** BTC value / managed equity the strategy wants; null = unknown, keep the current allocation. */
  share: number | null;
  /** Minimum |target − current| that justifies a trade at a daily close (0 = trade whenever an order is possible). */
  band: number;
  asOfDailyClose: number; // open time of the 23:00 UTC bar whose close produced this target
  reason: string;
}

/** Open time of the latest 23:00 UTC bar that has closed by `now`. */
export const latestDailyCloseBar = (now: number) => Math.floor(now / DAY_MS) * DAY_MS - HOUR_MS;

export function standingTarget(strategyId: string, bars: Bar[], asOfDailyClose: number): StandingTarget {
  if (!LIVE_STRATEGIES.includes(strategyId)) throw new Error(`${strategyId} is not enabled for live execution (only ${LIVE_STRATEGIES.join(', ')})`);
  const s: StrategyDef = getStrategy(strategyId);
  const i = bars.findIndex((b) => b.openTime === asOfDailyClose);
  if (i < 0 || !isDailyCloseBar(asOfDailyClose)) {
    return { strategyId, share: null, band: 0, asOfDailyClose, reason: `daily-close bar ${new Date(asOfDailyClose).toISOString().slice(0, 16)} not available yet` };
  }
  const window = bars.slice(Math.max(0, i - s.lookback + 1), i + 1);
  if (strategyId === 'trend_sma100d@1') {
    // Evaluate as if flat: ENTER ⇔ close > SMA. STAY_CASH ⇔ close ≤ SMA. SKIP ⇔ SMA undefined.
    const r = s.evaluate({ bars: window, coinbase: new Map(), premium: new Map(), position: null, exposure: 0 });
    const share = r.signal === 'ENTER' ? 1 : r.action === 'SKIP' ? null : 0;
    return { strategyId, share, band: 0, asOfDailyClose, reason: r.reason.replace(/^Trend entry: |^No trend: /, '') };
  }
  const r = s.evaluate({ bars: window, coinbase: new Map(), premium: new Map(), position: null, exposure: 0 });
  const tc = r.conditions.find((c) => c.key === 'target_exposure');
  const vol = r.conditions.find((c) => c.key === 'realized_vol')?.value ?? null;
  const share = tc && tc.met !== null && tc.value !== null ? tc.value : null;
  return {
    strategyId, share, band: Number(s.params.band), asOfDailyClose,
    reason: share === null ? r.reason : `30-day vol ${((vol ?? 0) * 100).toFixed(1)} % → target ${(share * 100).toFixed(1)} % BTC`,
  };
}
