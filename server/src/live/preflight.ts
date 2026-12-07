import { Pool } from 'pg';
import { loadCandles } from '../db/candles';
import { HOUR_MS } from '../strategy/types';
import { latestDailyCloseBar, standingTarget } from './allocation';
import { SpotExchange } from './exchange';
import { DEFAULT_LIMITS, LiveAccountRow, LiveEngine } from './live-engine';
import { planAllocation } from './live-planner';

/**
 * Read-only preflight: what the bot would see and do right now, without sending anything. Shows the account,
 * key permissions, managed assets and balances, the target, the intended orders and their estimated costs.
 * Used before activation and shown on the dashboard. Never returns or logs credentials.
 */
export async function preflight(pool: Pool, ex: SpotExchange, a: LiveAccountRow) {
  const out: Record<string, unknown> = { account: a.name, environment: a.environment, strategy: a.strategy_id, scope: a.scope, allowlist: a.allowlist, at: new Date().toISOString(), readOnly: true };
  const problems: string[] = [];
  const warnings: string[] = [];
  try {
    const t = await ex.serverTime();
    out.serverTime = new Date(t).toISOString();
    out.clockOffsetMs = Math.round(t - Date.now());
    if (Math.abs(t - Date.now()) > 1000) warnings.push(`local clock differs from Binance by ${Math.round(t - Date.now())} ms (signed requests correct for it)`);
  } catch (e) {
    problems.push(`Binance not reachable: ${(e as Error).message}`);
  }
  out.hasCredentials = ex.hasCredentials;
  if (!ex.hasCredentials) {
    problems.push(`no API key file configured for ${a.environment}`);
    out.problems = problems;
    out.warnings = warnings;
    out.ok = false;
    return out;
  }
  const engine = new LiveEngine(pool, ex, a.id, { loadBars: (f, t) => loadCandles(pool, 'binance', 'BTCUSDT', f, t) });
  try {
    const acct = await ex.account();
    out.permissions = { canTrade: acct.canTrade, canWithdraw: acct.canWithdraw, canDeposit: acct.canDeposit, accountType: acct.accountType, permissions: acct.permissions, takerFee: acct.takerCommission, makerFee: acct.makerCommission };
    if (!acct.canTrade) problems.push('account cannot trade (canTrade=false)');
    if (!acct.permissions.includes('SPOT')) problems.push('account has no SPOT permission');
    const r = await ex.apiRestrictions().catch((e) => ({ error: (e as Error).message }));
    out.apiKeyRestrictions = r;
    if (r && 'enableWithdrawals' in r) {
      if (r.enableWithdrawals) problems.push('API key can WITHDRAW: create a key with withdrawals disabled (the bot never needs them)');
      if (!r.enableSpotAndMarginTrading) problems.push('API key cannot trade spot (enable "Spot & Margin Trading")');
      if (!r.ipRestrict) warnings.push("API key is not restricted to this server's IP address (recommended)");
      if (r.enableFutures || r.enableMargin) warnings.push('API key also has futures/margin permissions the bot does not use');
    } else if (a.environment === 'production') {
      warnings.push('could not read API key restrictions');
    }
    const { rules, tickers, avgPrices } = await engine.marketFor(acct.balances.map((b) => b.asset));
    const dc = latestDailyCloseBar(Date.now());
    const bars = await loadCandles(pool, 'binance', 'BTCUSDT', dc - 2600 * HOUR_MS, dc + HOUR_MS);
    const target = standingTarget(a.strategy_id, bars, dc);
    const lim = { ...DEFAULT_LIMITS, ...(a.limits ?? {}) };
    const plan = planAllocation({
      holdings: acct.balances, scope: a.scope, allowlist: a.allowlist, rules, tickers, avgPrices, targetShare: target.share, rebalance: target.share !== null, minGap: 0,
      maxExposure: lim.maxExposure, feeRate: acct.takerCommission, maxSlippageBps: lim.maxSlippageBps, buyBlocked: null,
    });
    out.limits = lim;
    out.target = target;
    out.assets = plan.assets;
    out.equityUsdt = plan.equityUsdt;
    out.currentShare = plan.currentShare;
    out.intendedOrders = plan.legs;
    out.skipped = plan.skipped;
    out.estimatedCostUsdt = { fees: plan.legs.reduce((s, l) => s + l.estFeeUsdt, 0), maxSlippage: plan.legs.reduce((s, l) => s + l.maxSlippageUsdt, 0) };
    const btc = rules.get('BTCUSDT');
    out.btcusdtFilters = btc && { status: btc.status, stepSize: btc.stepSize, minQty: btc.minQty, tickSize: btc.tickSize, minNotional: btc.minNotional, maxNotional: btc.maxNotional };
    out.waitingFor = plan.waitingFor;
    const open = await ex.openOrders('BTCUSDT').catch(() => []);
    if (open.length) warnings.push(`${open.length} open BTCUSDT order(s) exist on the account (not placed by this bot?)`);
  } catch (e) {
    problems.push((e as Error).message);
  }
  out.problems = problems;
  out.warnings = warnings;
  out.ok = problems.length === 0;
  await pool.query(`UPDATE live_accounts SET last_preflight=$2 WHERE id=$1`, [a.id, JSON.stringify(out)]);
  return out;
}
