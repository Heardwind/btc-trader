import { Pool } from 'pg';
import { loadCandles } from '../db/candles';
import { HOUR_MS } from '../strategy/types';
import { getLadder, isLadder } from '../strategy/registry';
import { latestDailyCloseBar, liveLookbackHours, standingTarget } from './allocation';
import { AccountInfo, ExchangeRejected, SpotExchange } from './exchange';
import { DEFAULT_LIMITS, LiveAccountRow, LiveEngine } from './live-engine';
import { planAllocation } from './live-planner';
import { readAccount, recordHoldings, TradingAccess } from './holdings';

/**
 * Read-only preflight: what the bot would see and do right now, without sending anything. Shows the account,
 * key permissions, managed assets and balances, the target, the intended orders and their estimated costs.
 * Used before activation and shown on the dashboard. Never returns or logs credentials.
 */
export async function preflight(pool: Pool, ex: SpotExchange, a: LiveAccountRow) {
  const out: Record<string, unknown> = { account: a.name, environment: a.environment, strategy: a.strategy_id, scope: a.scope, allowlist: a.allowlist, at: new Date().toISOString(), readOnly: true };
  const chk = await connectionCheck(ex, a.environment);
  const { problems, warnings } = chk;
  Object.assign(out, chk.report);
  out.access = chk.access;
  // The account was read anyway: keep the dashboard's holdings current (read-only data, no extra request).
  if (chk.account && chk.access) await recordHoldings(pool, a.id, chk.account, chk.access);
  if (!chk.account) {
    out.problems = problems;
    out.warnings = warnings;
    out.ok = false;
    if (ex.hasCredentials) await pool.query(`UPDATE live_accounts SET last_preflight=$2 WHERE id=$1`, [a.id, JSON.stringify(out)]);
    return out;
  }
  const acct = chk.account;
  const engine = new LiveEngine(pool, ex, a.id, { loadBars: (f, t) => loadCandles(pool, 'binance', 'BTCUSDT', f, t) });
  try {
    const { rules, tickers, avgPrices } = await engine.marketFor(acct.balances.map((b) => b.asset));
    const dc = latestDailyCloseBar(Date.now());
    const target = isLadder(a.strategy_id)
      ? { strategyId: a.strategy_id, share: null, band: 0, asOfDailyClose: dc, reason: `lot ladder: decided at every hourly close from its lots (${getLadder(a.strategy_id).ladder.lotUsdt} USDT per lot); see the last cycle` }
      : standingTarget(a.strategy_id, await loadCandles(pool, 'binance', 'BTCUSDT', dc - liveLookbackHours(a.strategy_id) * HOUR_MS, dc + HOUR_MS), dc);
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

/** Binance codes meaning the key, secret/signature or key permissions were refused (rest-api.md error codes). */
const AUTH_CODES = new Set([-2014, -2015, -1022, -2008]);

/**
 * Signed, read-only connection check shared by the preflight and the dashboard's "Test connection" / "Save":
 * server time, account (balances, permissions, fees) and, on production, the API key's restrictions. Sends no order and
 * writes nothing.
 *
 * A successful signed GET /api/v3/account IS a valid connection, whatever the account's permission labels say (Binance
 * reports permission groups such as "TRD_GRP_072", not "SPOT") and whether or not the key can trade: a read-only key
 * connects and shows holdings. What trading needs (canTrade, the key's "Enable Spot & Margin Trading", the production
 * gate and activation) is reported separately in `access` and checked only when trading is started.
 * The one key property that blocks saving is the ability to withdraw: the bot never needs it, so such a key is not
 * stored. A zero balance is fine.
 */
export async function connectionCheck(ex: SpotExchange, environment: string) {
  const problems: string[] = [];
  const warnings: string[] = [];
  const report: Record<string, unknown> = { hasCredentials: ex.hasCredentials };
  let account: AccountInfo | null = null;
  let access: TradingAccess | null = null;
  try {
    const t = await ex.serverTime();
    report.serverTime = new Date(t).toISOString();
    report.clockOffsetMs = Math.round(t - Date.now());
    if (Math.abs(t - Date.now()) > 1000) warnings.push(`local clock differs from Binance by ${Math.round(t - Date.now())} ms (signed requests correct for it)`);
  } catch (e) {
    problems.push(`Binance not reachable: ${(e as Error).message}`);
    return { ok: false, problems, warnings, report, account, access };
  }
  if (!ex.hasCredentials) {
    problems.push(`no API credentials configured for ${environment}`);
    return { ok: false, problems, warnings, report, account, access };
  }
  try {
    const r = await readAccount(ex, environment);
    account = r.account;
    access = r.access;
    report.permissions = { canTrade: account.canTrade, canWithdraw: account.canWithdraw, canDeposit: account.canDeposit, accountType: account.accountType, permissions: account.permissions, takerFee: account.takerCommission, makerFee: account.makerCommission };
    report.apiKeyRestrictions = r.restrictions;
    const k = r.restrictions && !('error' in r.restrictions) ? r.restrictions : null;
    if (k?.enableWithdrawals) problems.push('API key can WITHDRAW: create a key with withdrawals disabled (the bot never needs them); it is not saved');
    if (k && !k.ipRestrict) warnings.push("API key is not restricted to this server's IP address (recommended)");
    if (k && (k.enableFutures || k.enableMargin)) warnings.push('API key also has futures/margin permissions the bot does not use');
    if (access.reasons.length) warnings.push(`connected for viewing; trading cannot start yet: ${access.reasons.join('; ')}`);
  } catch (e) {
    const code = e instanceof ExchangeRejected ? e.code : undefined;
    problems.push(code !== undefined && AUTH_CODES.has(code) ? `Binance rejected these credentials (${code}: ${(e as Error).message})` : (e as Error).message);
  }
  return { ok: problems.length === 0, problems, warnings, report, account, access };
}
