import { makeSmaTrend, makeVolTarget } from './daily';
import { makeDonchianEnsemble } from './ensemble';
import { makeLowCloseReversion } from './extremes';
import { LadderDef, LadderParams, makeLadder } from './ladder';
import { StrategyDef } from './types';

/** H5 frozen parameters (source values except capPerModel, volDays and replayDays; see docs/RESEARCH.md §16). */
export const H5_PARAMS = { lookbacks: [5, 10, 20, 30, 60, 90, 150, 250, 360], targetVol: 0.25, volDays: 90, capPerModel: 1, rebalanceThreshold: 0.2, replayDays: 540 };

/**
 * Registered single-position strategies. Every variant is backtested and logged.
 * Material changes = new version (new id); old ids are never edited in place.
 */
export const STRATEGIES: StrategyDef[] = [
  // H2 / H3 (docs/RESEARCH.md §9), pre-registered 2026-12-03. Decide only at the UTC daily close.
  makeSmaTrend('trend_sma100d@1', 'Daily trend (100-day SMA)', 1,
    'H2: long while the UTC daily close is above its 100-day SMA, cash otherwise. Decides once a day.', { smaDays: 100 }),
  makeVolTarget('voltarget_50@1', 'Volatility-targeted BTC (50% vol)', 1,
    'H3: BTC share = min(100%, 50% / 30-day realized vol), rebalanced at the daily close when off by >= 10 points.', { targetVol: 0.5, volDays: 30, band: 0.1, maxExposure: 1 }),
  // H5 / H6 (docs/RESEARCH.md §16), pre-registered 2026-12-07 before any run. Decide only at the UTC daily close.
  makeDonchianEnsemble('donchian_ens25@1', 'H5 Donchian trend ensemble (25% vol)', 1,
    'H5: average of 9 long-only Donchian trend models (5-360 days, ratcheting midpoint stop), each sized min(100%, 25% / 90-day vol); vol-driven rebalances only past 20% drift.', H5_PARAMS),
  makeLowCloseReversion('lowclose10_1d@1', 'H6 10-day low, hold 1 day', 1,
    'H6: buy with all equity when the daily close is the lowest of the last 10 daily closes; sell at the next daily close unless it is another 10-day low.', { days: 10 }),
];

/** H4 (docs/RESEARCH.md §11): dip-buying lot ladders. Identical entries; only the exit target differs. */
export const H4_BASE: Omit<LadderParams, 'aging'> = { lotUsdt: 1000, spacing: 0.03, levels: 3, refHours: 72, target: 0.02 };
export const LADDERS: LadderDef[] = [
  makeLadder('ladder_fixed2@1', 'H4-A dip ladder, fixed 2% target', 1,
    'H4-A: 3 x 1,000 USDT lots at -3/-6/-9% from the 72h high close; each lot sells independently at a fixed 2% net profit.', { ...H4_BASE, aging: [] }),
  makeLadder('ladder_aging@1', 'H4-B dip ladder, aging target', 1,
    'H4-B: same entries as H4-A; each lot targets 2% net, 1% after 24h, break-even (after both fees and slippage) after 72h.', { ...H4_BASE, aging: [{ afterHours: 24, target: 0.01 }, { afterHours: 72, target: 0 }] }),
];

export const isLadder = (id: string) => LADDERS.some((l) => l.id === id);
export const getLadder = (id: string): LadderDef => {
  const s = LADDERS.find((x) => x.id === id);
  if (!s) throw new Error(`unknown ladder strategy ${id}`);
  return s;
};

/** Name, description, params and lookback for any registered strategy (single-position or ladder). */
export type StrategyMeta = Pick<StrategyDef, 'id' | 'name' | 'version' | 'description' | 'lookback' | 'contiguousBars'> & { params: Record<string, unknown>; kind: 'position' | 'ladder' };
export const ALL_STRATEGIES: StrategyMeta[] = [
  ...STRATEGIES.map((s) => ({ ...s, kind: 'position' as const })),
  ...LADDERS.map((s) => ({ ...s, kind: 'ladder' as const })),
];
export const getStrategyMeta = (id: string): StrategyMeta => {
  const s = ALL_STRATEGIES.find((x) => x.id === id);
  if (!s) throw new Error(`unknown strategy ${id}`);
  return s;
};

export const getStrategy = (id: string): StrategyDef => {
  const s = STRATEGIES.find((x) => x.id === id);
  if (!s) throw new Error(`unknown strategy ${id}`);
  return s;
};

/**
 * Research verdict per strategy against its own pre-registered criteria (docs/RESEARCH.md). Shown on the dashboard so a
 * rejected experiment is never mistaken for a candidate. 'pending' = pre-registered, not yet evaluated.
 */
export type Verdict = 'rejected' | 'passed' | 'pending';
export const RESEARCH: Record<string, { tag: string; verdict: Verdict; note: string }> = {
  'trend_sma100d@1': { tag: 'H2', verdict: 'rejected', note: 'Failed §9 criterion 1 on validation (below exposure-matched BTC).' },
  'voltarget_50@1': { tag: 'H3', verdict: 'passed', note: 'Passed §9 narrowly; drawdown equal to exposure-matched BTC.' },
  'ladder_fixed2@1': { tag: 'H4-A', verdict: 'rejected', note: 'Beat cash, not exposure-matched BTC (§12).' },
  'ladder_aging@1': { tag: 'H4-B', verdict: 'rejected', note: 'Beat cash, not exposure-matched BTC in both periods (§12).' },
  'donchian_ens25@1': { tag: 'H5', verdict: 'rejected', note: 'Failed §16.7 criterion 2: below exposure-matched BTC in validation (90 USDT).' },
  'lowclose10_1d@1': { tag: 'H6', verdict: 'rejected', note: 'Failed §16.7 criteria 1-2: lost 36.7% in dev (90 USDT).' },
};
