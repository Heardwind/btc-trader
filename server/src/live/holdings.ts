import { Pool, PoolClient } from 'pg';
import { AccountInfo, ApiRestrictions, Balance, SpotExchange } from './exchange';

/**
 * Spot holdings as the dashboard shows them, and the read-only sync that keeps them current (docs/LIVE.md §5).
 * A sync is one signed GET /api/v3/account (plus, on production, GET /sapi/v1/account/apiRestrictions to learn what
 * the key may do). It never places, cancels or converts anything, so it runs while paused, on Save, on Refresh and
 * after a restart, and on production also while LIVE_PRODUCTION_ENABLED is off.
 */

export interface HoldingRow {
  asset: string;
  free: string;
  locked: string;
  total: string;
}

/** What the last read said about trading. Separate from the connection: a read-only key connects fine. */
export interface TradingAccess {
  canTrade: boolean;
  keyCanTrade: boolean | null; // production: the key's "Enable Spot & Margin Trading"; null where unknown (testnet)
  keyCanWithdraw: boolean | null;
  permissions: string[];
  accountType: string;
  reasons: string[]; // why this key/account cannot start trading; empty when it can
  checkedAt: string;
}

// ------------------------------------------------------------------------------------------ exact decimals

const DEC = /^\d+(\.\d+)?$/;
/** A balance as an exact decimal string: Binance's own text when present, else the number at Binance's 8 decimals. */
export function decText(text: string | undefined, n: number): string {
  if (text !== undefined && DEC.test(text)) return trim(text);
  return trim(Number.isFinite(n) && n > 0 ? n.toFixed(8) : '0');
}
function trim(x: string) {
  if (!x.includes('.')) return x.replace(/^0+(?=\d)/, '');
  const [i, f] = x.split('.');
  const frac = f.replace(/0+$/, '');
  const int = i.replace(/^0+(?=\d)/, '');
  return frac ? `${int}.${frac}` : int;
}
/** Exact sum of two non-negative decimal strings. */
export function decAdd(a: string, b: string): string {
  const [ai, af = ''] = a.split('.');
  const [bi, bf = ''] = b.split('.');
  const n = Math.max(af.length, bf.length);
  const sum = BigInt(ai + af.padEnd(n, '0')) + BigInt(bi + bf.padEnd(n, '0'));
  const s = sum.toString().padStart(n + 1, '0');
  return trim(n ? `${s.slice(0, s.length - n)}.${s.slice(s.length - n)}` : s);
}
export const decIsZero = (x: string) => /^0*(\.0*)?$/.test(x);

/** Every nonzero Spot balance, with BTC and USDT always listed (even at zero), BTC and USDT first. */
export function holdingsFrom(balances: Balance[]): HoldingRow[] {
  const rows = balances.map((b) => {
    const free = decText(b.freeText, b.free);
    const locked = decText(b.lockedText, b.locked);
    return { asset: b.asset, free, locked, total: decAdd(free, locked) };
  });
  const core = ['BTC', 'USDT'].map((a) => rows.find((r) => r.asset === a) ?? { asset: a, free: '0', locked: '0', total: '0' });
  const other = rows.filter((r) => r.asset !== 'BTC' && r.asset !== 'USDT' && !decIsZero(r.total)).sort((x, y) => x.asset.localeCompare(y.asset));
  return [...core, ...other];
}

// ------------------------------------------------------------------------------------------ trading access

export function tradingAccess(environment: string, acct: AccountInfo, restrictions: ApiRestrictions | null | { error: string }): TradingAccess {
  const reasons: string[] = [];
  const r = restrictions && !('error' in restrictions) ? restrictions : null;
  if (!acct.canTrade) {
    reasons.push('Binance reports canTrade=false for this key: it cannot place Spot orders (a read-only key, or trading is restricted on the account). Create or edit the key with "Enable Spot & Margin Trading" to start trading.');
  }
  if (environment === 'production') {
    if (restrictions && 'error' in restrictions) reasons.push(`the API key's permissions could not be read (GET /sapi/v1/account/apiRestrictions: ${restrictions.error}); trading does not start without them`);
    else if (!r) reasons.push("the API key's permissions could not be read; trading does not start without them");
    else {
      if (!r.enableSpotAndMarginTrading) reasons.push('the API key does not have "Enable Spot & Margin Trading" (a read-only key): it can show holdings but cannot trade');
      if (r.enableWithdrawals) reasons.push('the API key can withdraw: create a key with withdrawals disabled (the bot never needs them)');
    }
  }
  return {
    canTrade: acct.canTrade, keyCanTrade: r ? r.enableSpotAndMarginTrading : null, keyCanWithdraw: r ? r.enableWithdrawals : null,
    permissions: acct.permissions, accountType: acct.accountType, reasons, checkedAt: new Date().toISOString(),
  };
}

/** One read-only look at the account and (production) the key's restrictions. Throws if the account read fails. */
export async function readAccount(ex: SpotExchange, environment: string) {
  const account = await ex.account();
  const restrictions = environment === 'production' ? await ex.apiRestrictions().catch((e) => ({ error: (e as Error).message })) : null;
  return { account, restrictions, access: tradingAccess(environment, account, restrictions) };
}

// ------------------------------------------------------------------------------------------ storage

type Db = Pool | PoolClient;

export async function recordHoldings(db: Db, accountId: number, acct: AccountInfo, access: TradingAccess) {
  await db.query(`UPDATE live_accounts SET holdings=$2, holdings_synced_at=now(), holdings_error=NULL, holdings_error_at=NULL, trading_access=$3 WHERE id=$1`,
    [accountId, JSON.stringify(holdingsFrom(acct.balances)), JSON.stringify(access)]);
}

export async function recordHoldingsError(db: Db, accountId: number, message: string) {
  await db.query(`UPDATE live_accounts SET holdings_error=$2, holdings_error_at=now() WHERE id=$1`, [accountId, message]);
}

/** Read-only sync of one account's holdings. Never throws: a failure is recorded and the old snapshot is kept. */
export async function syncHoldings(db: Db, ex: SpotExchange, accountId: number, environment: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const { account, access } = await readAccount(ex, environment);
    await recordHoldings(db, accountId, account, access);
    return { ok: true };
  } catch (e) {
    const msg = (e as Error).message;
    await recordHoldingsError(db, accountId, msg).catch(() => undefined);
    return { ok: false, error: msg };
  }
}

/** The holdings snapshot for the dashboard, with its age and whether it should be treated as stale. */
export function holdingsView(
  row: { holdings?: HoldingRow[] | null; holdings_synced_at?: Date | string | null; holdings_error?: string | null; holdings_error_at?: Date | string | null; trading_access?: TradingAccess | null },
  cycleMs: number,
  now = Date.now(),
) {
  const ms = (v: Date | string | null | undefined) => (v ? new Date(v).getTime() : null);
  const synced = ms(row.holdings_synced_at);
  const failed = ms(row.holdings_error_at);
  const maxAge = Math.max(3 * cycleMs, 3 * 60_000);
  let staleReason: string | null = null;
  if (synced === null) staleReason = failed !== null ? `no successful read yet: ${row.holdings_error}` : 'not synced yet';
  else if (failed !== null && failed > synced) staleReason = `the last read failed (${row.holdings_error}); showing the last successful one`;
  else if (now - synced > maxAge) staleReason = `older than ${Math.round(maxAge / 60_000)} minutes: the scheduler has not read the account since`;
  return {
    rows: row.holdings ?? null,
    syncedAt: synced === null ? null : new Date(synced).toISOString(),
    stale: staleReason !== null,
    staleReason,
    error: row.holdings_error ?? null,
    errorAt: failed === null ? null : new Date(failed).toISOString(),
    access: row.trading_access ?? null,
  };
}
