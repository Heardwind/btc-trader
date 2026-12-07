import { StrategyResult } from '../strategy/types';
import { floorStep } from './fill-model';

/** What one single-position strategy decision asks the execution layer to do. */
export type Intended = { side: 'BUY'; budgetUsdt: number; stopPrice: number | null } | { side: 'SELL'; qty: number };

/**
 * Shared sizing rule for the backtest and the paper engine (one implementation, so they cannot drift apart).
 * Everything is valued at the decision bar's close; the fill happens later (next open in the backtest, the live
 * book in paper), so quantities are re-derived from the budget at fill time.
 *  - ENTER: spend free USDT up to `maxExposure` of equity.
 *  - EXIT: sell all whole lot steps of BTC.
 *  - REBALANCE: move the BTC share of equity to min(target, maxExposure).
 */
export function planSpotOrder(r: StrategyResult, account: { usdt: number; btc: number }, decisionClose: number, maxExposure: number): Intended | null {
  const { usdt, btc } = account;
  const equity = usdt + btc * decisionClose;
  if (r.signal === 'ENTER') {
    return { side: 'BUY', budgetUsdt: Math.max(0, Math.min(usdt, maxExposure * equity - btc * decisionClose)), stopPrice: r.stopPrice ?? null };
  }
  if (r.signal === 'EXIT') return { side: 'SELL', qty: floorStep(btc) };
  if (r.signal === 'REBALANCE' && r.targetExposure !== undefined) {
    const target = Math.min(r.targetExposure, maxExposure);
    const delta = target * equity - btc * decisionClose;
    return delta > 0
      ? { side: 'BUY', budgetUsdt: Math.max(0, Math.min(usdt, delta)), stopPrice: null }
      : { side: 'SELL', qty: floorStep(Math.min(-delta / decisionClose, btc)) };
  }
  return null;
}
