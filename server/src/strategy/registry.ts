import { makeBreakout } from './breakout';
import { StrategyDef } from './types';

/**
 * The complete, pre-registered search space for hypothesis H1. Every variant is backtested and logged.
 * Material changes = new version (new id); old ids are never edited in place.
 */
export const STRATEGIES: StrategyDef[] = [
  makeBreakout('breakout_baseline@1', 'Breakout baseline', 1,
    'Deterministic benchmark: 24h Donchian breakout, 12h channel exit, 2.5 ATR stop. No filters.', {}),
  makeBreakout('breakout_flow@1', 'Breakout + spot flow', 1,
    'Baseline + taker-buy share >= 52% and volume >= 24h median on the breakout bar.', { useFlow: true }),
  makeBreakout('breakout_xvenue@1', 'Breakout + Coinbase confirm', 1,
    'Baseline + Coinbase BTC-USD must break its own 24h high in the same hour.', { useCoinbase: true }),
  makeBreakout('breakout_confirmed@1', 'Breakout confirmed (H1)', 1,
    'H1: baseline + spot flow + Coinbase confirmation.', { useFlow: true, useCoinbase: true }),
  makeBreakout('breakout_confirmed_prem@1', 'H1 + perp premium filter', 1,
    'H1 + skip when perp premium is above its 95th percentile over 30 days.', { useFlow: true, useCoinbase: true, usePremium: true }),
];

export const getStrategy = (id: string): StrategyDef => {
  const s = STRATEGIES.find((x) => x.id === id);
  if (!s) throw new Error(`unknown strategy ${id}`);
  return s;
};
