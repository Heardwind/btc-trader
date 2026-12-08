import { Pool } from 'pg';
import { config } from '../config';
import { getLadder, isLadder } from '../strategy/registry';
import { ACTIVATION_PHRASE, activateLiveAccount, setLivePause } from './accounts';
import { liveStrategyCatalog } from './allocation';
import { CredEnv, CredentialStatus } from './credential-store';
import { SpotExchange } from './exchange';
import { DEFAULT_LIMITS, LiveAccountRow } from './live-engine';
import { dispatchPending } from './order-safety';
import { preflight } from './preflight';

/**
 * Start trading / Stop trading for a connected account (docs/LIVE.md §5). Connecting never trades; Start is the one
 * explicit action that lets the scheduler send orders for the selected strategy, and Stop pauses it again without
 * selling anything.
 *
 * Start re-checks everything at the moment of the click, on the server, with fresh read-only requests: account state,
 * no dispatch still unresolved, usable credentials, the production server gate (LIVE_PRODUCTION_ENABLED), what Binance
 * says this key may do (canTrade; on production the key's "Enable Spot & Margin Trading" and no withdrawals), and, for
 * the first production start, the typed activation phrase. The same check, without starting, feeds the dashboard's
 * confirmation: the strategy, its limits, and which existing assets it may convert.
 */

export interface StartDeps {
  exchangeFor: (env: string) => SpotExchange | { error: string };
  credentialStatus: (env: CredEnv) => CredentialStatus;
}

export interface ConvertItem {
  asset: string;
  qty: number;
  valueUsdt: number | null;
  how: string;
}

export interface StartCheck {
  available: boolean;
  blockers: string[];
  environment: string;
  firstStart: boolean;
  /** Typed confirmation needed for the first production start (the existing activation safeguard); else null. */
  phrase: string | null;
  strategy: { id: string; tag: string; name: string; kind: string; cadence: string } | null;
  scope: string;
  allowlist: string[];
  limits: typeof DEFAULT_LIMITS;
  lotUsdt: number | null;
  equityUsdt: number | null;
  /** Existing holdings the strategy may convert to BTC/USDT once started (none for ladders). */
  convert: ConvertItem[];
  untouched: string[];
  intendedOrders: { purpose: string; side: string; symbol: string; quantity: string; price: string; estNotionalUsdt: number }[];
  checkedAt: string;
}

export async function startCheck(pool: Pool, deps: StartDeps, id: number): Promise<StartCheck> {
  const a: LiveAccountRow | undefined = (await pool.query(`SELECT * FROM live_accounts WHERE id=$1`, [id])).rows[0];
  if (!a) throw new Error('no such account');
  const env = a.environment;
  const meta = liveStrategyCatalog().find((s) => s.id === a.strategy_id) ?? null;
  const lim = { ...DEFAULT_LIMITS, ...(a.limits ?? {}) };
  const out: StartCheck = {
    available: false, blockers: [], environment: env, firstStart: !a.activated_at,
    phrase: env === 'production' && !a.activated_at ? ACTIVATION_PHRASE(a.name, env) : null,
    strategy: meta && { id: meta.id, tag: meta.tag, name: meta.name, kind: meta.kind, cadence: meta.cadence },
    scope: a.scope, allowlist: a.allowlist, limits: lim, lotUsdt: isLadder(a.strategy_id) ? getLadder(a.strategy_id).ladder.lotUsdt : null,
    equityUsdt: null, convert: [], untouched: [], intendedOrders: [], checkedAt: new Date().toISOString(),
  };
  const b = out.blockers;
  if (env !== 'testnet' && env !== 'production') b.push('simulator accounts are run only by the verification scripts');
  if (a.state === 'disabled') b.push('the account is disabled');
  if (a.state === 'active') b.push('trading is already running');
  if (await dispatchPending(pool, a.id)) b.push('a previous order dispatch is still unresolved (pause pending); Start becomes available once it is reconciled');
  if (env === 'production' && !config.live.productionEnabled) {
    b.push('production trading is switched off on this server: LIVE_PRODUCTION_ENABLED is not "true" in the backend .env (set it and restart the server to allow production orders)');
  }
  if (env === 'testnet' || env === 'production') {
    const st = deps.credentialStatus(env);
    if (!st.configured) b.push(`no ${env} credentials are saved`);
    if (st.conflict) b.push(st.conflict);
    if (st.error) b.push(`saved ${env} credentials are not usable: ${st.error}`);
    const ex = deps.exchangeFor(env);
    if ('error' in ex) b.push(ex.error);
    else if (st.configured && !st.error) {
      // Read-only: account, key restrictions, market data; records the holdings snapshot and the preflight.
      const pf = (await preflight(pool, ex, a)) as Record<string, unknown> & {
        ok: boolean; problems?: string[]; access?: { reasons: string[] } | null; equityUsdt?: number;
        assets?: { asset: string; free: number; locked: number; valueUsdt: number | null; status: string; note: string; managed: boolean }[];
        intendedOrders?: { purpose: string; side: string; symbol: string; quantity: string; price: string; estNotionalUsdt: number; from: string }[];
      };
      if (!pf.access) b.push(...(pf.problems?.length ? pf.problems : ['the account could not be read']));
      else {
        b.push(...pf.access.reasons);
        out.equityUsdt = pf.equityUsdt ?? null;
        const assets = pf.assets ?? [];
        if (isLadder(a.strategy_id)) {
          out.untouched = assets.filter((x) => !['BTC', 'USDT'].includes(x.asset) && x.free + x.locked > 0).map((x) => x.asset);
        } else {
          const legs = pf.intendedOrders ?? [];
          out.intendedOrders = legs.map(({ purpose, side, symbol, quantity, price, estNotionalUsdt }) => ({ purpose, side, symbol, quantity, price, estNotionalUsdt }));
          out.convert = assets.filter((x) => x.status === 'convert').map((x) => {
            const leg = legs.find((l) => l.purpose === 'conversion' && l.from === x.asset);
            return { asset: x.asset, qty: x.free + x.locked, valueUsdt: x.valueUsdt, how: leg ? `${leg.side} ${leg.quantity} ${leg.symbol} @ ${leg.price}` : x.note };
          });
          out.untouched = assets.filter((x) => !['BTC', 'USDT'].includes(x.asset) && x.status !== 'convert' && x.free + x.locked > 0).map((x) => `${x.asset} (${x.status}${x.note ? `: ${x.note}` : ''})`);
        }
      }
    }
  }
  out.available = b.length === 0;
  return out;
}

/**
 * Starts trading after the same checks, re-run now. The first production start needs the typed phrase. Callers hold
 * the scheduler's exclusive section, so no cycle runs between the check and the state change.
 */
export async function startTrading(pool: Pool, deps: StartDeps, id: number, confirm: string | undefined): Promise<{ state: 'active'; check: StartCheck }> {
  const chk = await startCheck(pool, deps, id);
  if (!chk.available) throw new Error(`Start is not available: ${chk.blockers.join('; ')}`);
  const a: LiveAccountRow = (await pool.query(`SELECT * FROM live_accounts WHERE id=$1`, [id])).rows[0];
  if (chk.phrase !== null && confirm !== chk.phrase) throw new Error(`type the confirmation exactly: ${chk.phrase}`);
  if (a.activated_at) await setLivePause(pool, id, false, '');
  else {
    const note = a.environment === 'production'
      ? `production trading started from the dashboard: ${chk.strategy?.tag ?? a.strategy_id}, max BTC share ${chk.limits.maxExposure}, converts ${chk.convert.map((c) => c.asset).join(', ') || 'nothing'}`
      : 'Spot Testnet trading started from the dashboard';
    await activateLiveAccount(pool, a.name, ACTIVATION_PHRASE(a.name, a.environment), note);
  }
  return { state: 'active', check: chk };
}

/**
 * Stop trading = persistent pause. Sells nothing, keeps the connection, and the scheduler keeps reconciling earlier
 * orders and fills. Returns 'pause pending' while an order dispatch granted before the stop may still reach Binance,
 * 'paused' once no new order can be dispatched.
 */
export async function stopTrading(pool: Pool, id: number) {
  return setLivePause(pool, id, true, 'stopped from the dashboard');
}
