import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate';
import { config } from '../src/config';
import { createLiveAccount } from '../src/live/accounts';
import { AccountInfo, ApiRestrictions } from '../src/live/exchange';
import { decAdd, holdingsFrom, holdingsView } from '../src/live/holdings';
import { LiveService } from '../src/live/live.controller';
import { connectionCheck } from '../src/live/preflight';
import { SimExchange } from '../src/live/sim-exchange';
import { startCheck, startTrading, stopTrading } from '../src/live/trading-control';

/**
 * Connect → view holdings → Start / Stop (docs/LIVE.md §5). Exchange stubs only (no network); the database tests use the
 * DISPOSABLE Postgres given by LIVE_TEST_DATABASE_URL (skipped when unset).
 */

// The account read the operator's real Binance key returned (shape and values that matter; no identifiers).
const REAL_SHAPE = {
  canTrade: true, canWithdraw: true, canDeposit: true, accountType: 'SPOT', permissions: ['TRD_GRP_072', 'PRE_MARKET'], takerCommission: 0.001, makerCommission: 0.001, updateTime: 1,
  balances: [
    { asset: 'BTC', free: 0, locked: 0, freeText: '0.00000000', lockedText: '0.00000000' },
    { asset: 'ETH', free: 0.01234567, locked: 0, freeText: '0.01234567', lockedText: '0.00000000' },
    { asset: 'BNB', free: 0.00000123, locked: 0.5, freeText: '0.00000123', lockedText: '0.50000000' },
    { asset: 'SHIB', free: 12345678.12345678, locked: 0.00000001, freeText: '12345678.12345678', lockedText: '0.00000001' },
    { asset: 'LDUSDT', free: 0, locked: 0, freeText: '0.00000000', lockedText: '0.00000000' },
  ],
} satisfies AccountInfo;

/** A stand-in exchange that answers reads and records every call; it has no order endpoint that could succeed. */
function stubEx(acct: AccountInfo, restrictions: ApiRestrictions | null = null) {
  const calls: string[] = [];
  return {
    calls,
    ex: {
      environment: 'production', hasCredentials: true,
      serverTime: async () => Date.now(),
      account: async () => (calls.push('account'), acct),
      apiRestrictions: async () => (calls.push('apiRestrictions'), restrictions),
      newOrder: async () => {
        calls.push('order');
        throw new Error('no order may be sent');
      },
    } as never,
  };
}
const R = (o: Partial<ApiRestrictions>): ApiRestrictions => ({ enableReading: true, enableSpotAndMarginTrading: true, enableWithdrawals: false, ipRestrict: true, ...o });

describe('connection = a successful Spot account read', () => {
  it('the real account shape (permission groups, zero BTC/USDT, other assets) is a valid connection', async () => {
    const { ex, calls } = stubEx({ ...REAL_SHAPE, canWithdraw: false }, R({}));
    const r = await connectionCheck(ex, 'production');
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.access?.reasons).toEqual([]);
    expect(calls).not.toContain('order');
  });

  it('a read-only key connects and saves, and says why it cannot trade', async () => {
    const testnet = await connectionCheck(stubEx({ ...REAL_SHAPE, canTrade: false }).ex, 'testnet');
    expect(testnet.ok).toBe(true);
    expect(testnet.access?.reasons.join()).toMatch(/canTrade=false/);
    const prod = await connectionCheck(stubEx(REAL_SHAPE, R({ enableSpotAndMarginTrading: false })).ex, 'production');
    expect(prod.ok).toBe(true);
    expect(prod.access?.reasons.join()).toMatch(/Enable Spot & Margin Trading/);
  });

  it('a key that can withdraw is still refused (the bot never needs it)', async () => {
    const r = await connectionCheck(stubEx(REAL_SHAPE, R({ enableWithdrawals: true })).ex, 'production');
    expect(r.ok).toBe(false);
    expect(r.problems.join()).toMatch(/WITHDRAW/);
  });
});

describe('Spot holdings', () => {
  it('lists every nonzero balance with free, locked and an exact total; BTC and USDT always, first', () => {
    expect(holdingsFrom(REAL_SHAPE.balances)).toEqual([
      { asset: 'BTC', free: '0', locked: '0', total: '0' },
      { asset: 'USDT', free: '0', locked: '0', total: '0' },
      { asset: 'BNB', free: '0.00000123', locked: '0.5', total: '0.50000123' },
      { asset: 'ETH', free: '0.01234567', locked: '0', total: '0.01234567' },
      { asset: 'SHIB', free: '12345678.12345678', locked: '0.00000001', total: '12345678.12345679' }, // beyond double precision
    ]);
    expect(decAdd('0.1', '0.2')).toBe('0.3');
    expect(decAdd('999.99999999', '0.00000001')).toBe('1000');
  });

  it('marks the snapshot stale when it is old or the last read failed', () => {
    const now = Date.parse('2026-12-08T12:00:00Z');
    const fresh = holdingsView({ holdings: [], holdings_synced_at: new Date(now - 30_000) }, 60_000, now);
    expect(fresh.stale).toBe(false);
    expect(holdingsView({ holdings: [], holdings_synced_at: new Date(now - 10 * 60_000) }, 60_000, now).stale).toBe(true);
    const failed = holdingsView({ holdings: [], holdings_synced_at: new Date(now - 60_000), holdings_error: 'HTTP 503', holdings_error_at: new Date(now - 1000) }, 60_000, now);
    expect(failed.stale).toBe(true);
    expect(failed.staleReason).toMatch(/HTTP 503/);
    expect(holdingsView({}, 60_000, now)).toMatchObject({ rows: null, syncedAt: null, stale: true });
  });
});

const DB_URL = process.env.LIVE_TEST_DATABASE_URL;

describe.skipIf(!DB_URL)('Start / Stop and passive syncing (disposable DB)', () => {
  let pool: Pool;
  beforeAll(async () => {
    if (!/test/.test(new URL(DB_URL!).pathname)) throw new Error('LIVE_TEST_DATABASE_URL must name a disposable *test* database');
    // Own schema: other files share this database, run in parallel and clear live_* tables.
    const setup = new Pool({ connectionString: DB_URL });
    await setup.query('DROP SCHEMA IF EXISTS holdings_test CASCADE; CREATE SCHEMA holdings_test');
    await setup.end();
    pool = new Pool({ connectionString: DB_URL, options: '-c search_path=holdings_test' });
    await migrate(pool);
  });
  afterAll(async () => pool?.end());
  // Other test files share this database and run in parallel: touch only this file's accounts (names hs-*).
  beforeEach(async () => {
    const mine = `(SELECT id FROM live_accounts WHERE name LIKE 'hs-%')`;
    for (const t of ['live_ladder_lots', 'live_ladder_state', 'live_fills', 'live_orders', 'live_cash_flows', 'live_ledger', 'live_equity', 'live_cycles']) await pool.query(`DELETE FROM ${t} WHERE account_id IN ${mine}`);
    await pool.query(`DELETE FROM live_accounts WHERE name LIKE 'hs-%'`);
  });

  /** A connected account exactly as Save leaves it: paused, never activated. */
  async function connected(environment: 'testnet' | 'production', name: string) {
    const id = await createLiveAccount(pool, { name, environment, strategyId: 'trend_sma100d@1' });
    await pool.query(`UPDATE live_accounts SET state='paused', pause_reason='connected from the dashboard; trading not started', paused_at=now() WHERE id=$1`, [id]);
    return id;
  }
  function sim(opts: { canTrade?: boolean; restrictions?: ApiRestrictions | null } = {}) {
    const s = new SimExchange();
    s.setBook('BTCUSDT', 60_000);
    s.setBook('ETHUSDT', 3_000);
    s.deposit('USDT', 500);
    s.deposit('ETH', 0.5);
    s.deposit('XYZ', 7); // no market: shown, never converted
    const account = s.account.bind(s);
    s.account = async () => ({ ...(await account()), canTrade: opts.canTrade ?? true, permissions: ['TRD_GRP_072', 'PRE_MARKET'] });
    s.apiRestrictions = async () => (opts.restrictions === undefined ? null : opts.restrictions) as never;
    return s;
  }
  const deps = (ex: SimExchange) => ({ exchangeFor: () => ex, credentialStatus: () => ({ configured: true, conflict: null, error: null }) as never });
  const orders = (s: SimExchange) => s.calls.filter((c) => c.startsWith('order:')).length;
  const row = async (id: number) => (await pool.query(`SELECT * FROM live_accounts WHERE id=$1`, [id])).rows[0];

  it('production with LIVE_PRODUCTION_ENABLED off: the scheduler reads holdings and sends nothing', async () => {
    expect(config.live.productionEnabled).toBe(false);
    const id = await connected('production', 'hs-prod');
    const s = sim({ restrictions: R({}) });
    const svc = Object.assign(Object.create(LiveService.prototype), { db: { pool, event: async () => undefined }, engines: new Map(), exchanges: new Map(), busy: false, lastTickAt: null, log: { log() {}, error() {} } });
    svc.exchangeFor = () => s;
    await svc.tick();
    await svc.tick();
    const a = await row(id);
    expect(a.holdings.map((h: { asset: string }) => h.asset)).toEqual(['BTC', 'USDT', 'ETH', 'XYZ']);
    expect(a.holdings_synced_at).not.toBeNull();
    expect(a.state).toBe('paused');
    expect(orders(s)).toBe(0);
    expect((await pool.query(`SELECT count(*)::int n FROM live_cycles WHERE account_id=$1`, [id])).rows[0].n).toBe(0); // no order cycle at all
  });

  it('production Start is unavailable while the gate is off; holdings and the conversion preview are still shown', async () => {
    const id = await connected('production', 'hs-prod');
    const s = sim({ restrictions: R({}) });
    const chk = await startCheck(pool, deps(s), id);
    expect(chk.available).toBe(false);
    expect(chk.blockers.join()).toMatch(/LIVE_PRODUCTION_ENABLED/);
    expect(chk.phrase).toBe('ACTIVATE hs-prod ON PRODUCTION');
    expect(chk.convert.map((c) => c.asset)).toEqual(['ETH']);
    expect(chk.untouched.join()).toMatch(/XYZ/);
    await expect(startTrading(pool, deps(s), id, 'ACTIVATE hs-prod ON PRODUCTION')).rejects.toThrow(/LIVE_PRODUCTION_ENABLED/);
    expect((await row(id)).state).toBe('paused');
    expect((await row(id)).holdings).not.toBeNull();
    expect(orders(s)).toBe(0);
  });

  it('a read-only key: holdings visible, Start refused with the reason', async () => {
    const id = await connected('testnet', 'hs-tn');
    const s = sim({ canTrade: false });
    const chk = await startCheck(pool, deps(s), id);
    expect(chk.available).toBe(false);
    expect(chk.blockers.join()).toMatch(/canTrade=false/);
    await expect(startTrading(pool, deps(s), id, undefined)).rejects.toThrow(/canTrade=false/);
    const a = await row(id);
    expect(a.state).toBe('paused');
    expect(a.activated_at).toBeNull();
    expect(a.holdings.length).toBeGreaterThan(2);
    expect(orders(s)).toBe(0);
  });

  it('Start activates; Stop pauses (pending while a dispatch grant is outstanding) and Start is needed again', async () => {
    const id = await connected('testnet', 'hs-tn');
    const s = sim();
    expect((await startTrading(pool, deps(s), id, undefined)).state).toBe('active');
    expect((await row(id)).state).toBe('active');
    expect(orders(s)).toBe(0); // Start changes state only; orders come from the scheduler's cycle
    await pool.query(`INSERT INTO live_orders (account_id, client_order_id, purpose, symbol, side, type, status, dispatch_pending) VALUES ($1,'inflight','rebalance','BTCUSDT','BUY','LIMIT','SUBMITTING',true)`, [id]);
    expect(await stopTrading(pool, id)).toBe('pause pending');
    expect((await startCheck(pool, deps(s), id)).blockers.join()).toMatch(/unresolved/);
    await pool.query(`UPDATE live_orders SET dispatch_pending=false, status='EXPIRED' WHERE client_order_id='inflight'`);
    expect(await stopTrading(pool, id)).toBe('paused');
    const a = await row(id);
    expect(a.state).toBe('paused');
    const again = await startCheck(pool, deps(s), id);
    expect(again.available).toBe(true);
    expect(again.firstStart).toBe(false);
    expect(again.phrase).toBeNull(); // testnet: no typed phrase
  });
});
