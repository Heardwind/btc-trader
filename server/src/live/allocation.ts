import { DAY_MS, dailyCloses, isDailyCloseBar } from '../strategy/daily';
import { ensembleState } from '../strategy/ensemble';
import { ALL_STRATEGIES, getStrategy, getStrategyMeta, H5_PARAMS, isLadder, RESEARCH } from '../strategy/registry';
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
 *  - H5 donchian_ens25@1: the ensemble target (pure replay of 540 daily closes, the same ensembleState() evaluate()
 *    uses). Its rule trades on a sub-model entry/exit day at any gap, otherwise only when the drift exceeds 20 % of
 *    the target: band = 0 on a signal day (or a zero target), else 0.2 × target.
 *  - H6 lowclose10_1d@1: 100 % BTC if the daily close is a 10-day low, else 0 % (evaluated as if flat: a held position
 *    is kept exactly when evaluate() would HOLD on another low, and sold otherwise). Unknown: keep the allocation.
 *  - H4-A/H4-B ladders: lot-based, decided hourly by the ladder path in live-engine.ts, not by a target share.
 */

/** Every registered BTC/USDT Spot strategy (single-position and ladder) can run live; deleted ids are not registered. */
export const LIVE_STRATEGIES = ALL_STRATEGIES.map((s) => s.id);

/** Strategy list for the dashboard and API validation: the registry plus its research verdict. */
export const liveStrategyCatalog = () =>
  ALL_STRATEGIES.map((s) => ({
    id: s.id, name: s.name, description: s.description, kind: s.kind, params: s.params,
    tag: RESEARCH[s.id]?.tag ?? s.id, verdict: RESEARCH[s.id]?.verdict ?? 'pending', verdictNote: RESEARCH[s.id]?.note ?? '',
    cadence: s.kind === 'ladder' ? 'hourly' : 'daily',
  }));

/** Hours of closed bars a live decision of this strategy needs (its own lookback, plus margin for gaps). */
export const liveLookbackHours = (strategyId: string) => getStrategyMeta(strategyId).lookback + 48;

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
  if (!LIVE_STRATEGIES.includes(strategyId)) throw new Error(`${strategyId} is not a registered Spot strategy`);
  if (isLadder(strategyId)) throw new Error(`${strategyId} is a lot ladder: it has no standing target share`);
  const s: StrategyDef = getStrategy(strategyId);
  const i = bars.findIndex((b) => b.openTime === asOfDailyClose);
  if (i < 0 || !isDailyCloseBar(asOfDailyClose)) {
    return { strategyId, share: null, band: 0, asOfDailyClose, reason: `daily-close bar ${new Date(asOfDailyClose).toISOString().slice(0, 16)} not available yet` };
  }
  const window = bars.slice(Math.max(0, i - s.lookback + 1), i + 1);
  if (strategyId === 'trend_sma100d@1' || strategyId === 'lowclose10_1d@1') {
    // Evaluate as if flat. H2: ENTER ⇔ close > SMA. H6: ENTER ⇔ the close is a 10-day low (in a position the same
    // close means HOLD one more day; any other close means EXIT). SKIP ⇔ inputs incomplete.
    const r = s.evaluate({ bars: window, coinbase: new Map(), premium: new Map(), position: null, exposure: 0 });
    const share = r.signal === 'ENTER' ? 1 : r.action === 'SKIP' ? null : 0;
    const why = strategyId === 'lowclose10_1d@1' ? (share === 1 ? `10-day low close: hold BTC for one day (${r.reason})` : share === 0 ? `no 10-day low: hold USDT (${r.reason})` : r.reason) : r.reason.replace(/^Trend entry: |^No trend: /, '');
    return { strategyId, share, band: 0, asOfDailyClose, reason: why };
  }
  if (strategyId === 'donchian_ens25@1') {
    const { closes } = dailyCloses(window, H5_PARAMS.replayDays);
    const st = ensembleState(closes, H5_PARAMS);
    const longs = st.models.filter((m) => m.pos === 1).length;
    if (st.target === null) return { strategyId, share: null, band: 0, asOfDailyClose, reason: `H5 ensemble unavailable (${st.closesUsed} daily closes, vol ${st.vol === null ? 'n/a' : (st.vol * 100).toFixed(1) + ' %'})` };
    const band = st.signalEvent || st.target === 0 ? 0 : H5_PARAMS.rebalanceThreshold * st.target;
    const changed = st.models.filter((m) => m.changedToday).map((m) => `${m.n}d ${m.pos ? 'entry' : 'exit'}`);
    return {
      strategyId, share: st.target, band, asOfDailyClose,
      reason: `${longs}/${st.models.length} Donchian models long, vol ${((st.vol ?? 0) * 100).toFixed(1)} % → target ${(st.target * 100).toFixed(1)} % BTC${changed.length ? ` (signal today: ${changed.join(', ')})` : `; rebalances only past ${(H5_PARAMS.rebalanceThreshold * 100).toFixed(0)} % drift`}`,
    };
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
