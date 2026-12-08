/**
 * What the CURRENT live engine does across restarts, crashes and a laptop → cloud move (investigation only; no
 * source changes). Real LiveEngine, real schema, real H2 (trend_sma100d@1) against the in-memory SimExchange, on TWO
 * disposable databases (LIVE_TEST_DATABASE_URL = the "laptop", LIVE_TEST_DATABASE_URL_2 = the "cloud"). Skipped
 * when unset; refuses database names without "test".
 *
 *   docker run -d --rm --name btc-restart-pg -p 127.0.0.1:5436:5432 -e POSTGRES_USER=fix -e POSTGRES_PASSWORD=fix \
 *     -e POSTGRES_DB=fix --tmpfs /var/lib/postgresql/data postgres:17
 *   docker exec btc-restart-pg psql -U fix -c "create database laptop_test" -c "create database cloud_test"
 *   LIVE_TEST_DATABASE_URL=postgres://fix:fix@127.0.0.1:5436/laptop_test \
 *   LIVE_TEST_DATABASE_URL_2=postgres://fix:fix@127.0.0.1:5436/cloud_test pnpm exec vitest run test/restart-migration.test.ts
 *
 * A "restart" is a new Pool + new LiveEngine on the same database (the backend keeps nothing else between runs). A
 * "crash" ends every database session of the worker (pg_terminate_backend) while its exchange call never returns.
 * A "migrated database" is a row-for-row copy of every live table (and sequence positions) into the second database.
 */
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate';
import { ACTIVATION_PHRASE, activateLiveAccount, createLiveAccount, explainLiveOrder, setLivePause } from '../src/live/accounts';
import { OrderState } from '../src/live/exchange';
import { LiveEngine } from '../src/live/live-engine';
import { SimExchange } from '../src/live/sim-exchange';
import { Bar, HOUR_MS } from '../src/strategy/types';

const URL_A = process.env.LIVE_TEST_DATABASE_URL;
const URL_B = process.env.LIVE_TEST_DATABASE_URL_2;
const DAY = 24 * HOUR_MS;
const T0 = Date.UTC(2026, 0, 1);
const UP_DAYS = 140;
// 140 days of steady uptrend (H2: close > 100-day SMA → 100 % BTC), then a crash to 20 000 (below the SMA → 0 %).
const BARS: Bar[] = Array.from({ length: 150 * 24 }, (_, i) => {
  const c = i < UP_DAYS * 24 ? 30_000 + i * 5 : 20_000;
  return { openTime: T0 + i * HOUR_MS, open: c, high: c, low: c, close: c, volume: 1, quoteVolume: c, takerBuyBase: 0.5 };
});
const PX_UP = BARS[UP_DAYS * 24 - 1].close;
const PX_DOWN = 20_000;
const NAME = 'h2';

let clock = 0;
const pools: Pool[] = [];
let laptop: Pool;
let cloud: Pool;

function mkPool(url: string, name: string) {
  const p = new Pool({ connectionString: url, application_name: name, max: 4 });
  p.on('error', () => undefined); // a terminated session (simulated crash) must not kill the runner
  pools.push(p);
  return p;
}
function mkSim() {
  const sim = new SimExchange();
  sim.now = () => clock;
  sim.setBook('BTCUSDT', PX_UP, 1);
  sim.setBook('BTCUSDC', PX_UP * 1.0002, 2);
  sim.setBook('USDCUSDT', 0.9999, 1);
  return sim;
}
const mkEngine = (pool: Pool, sim: SimExchange, id: number, productionEnabled = false) =>
  new LiveEngine(pool, sim, id, { loadBars: async (f, t) => BARS.filter((b) => b.openTime >= f && b.openTime <= t && b.openTime < clock - HOUR_MS + 1), now: () => clock, productionEnabled });
async function account(pool: Pool, env: 'sim' | 'production' = 'sim', cap = 1) {
  const id = await createLiveAccount(pool, { name: NAME, environment: env, strategyId: 'trend_sma100d@1', limits: { maxExposure: cap } });
  await activateLiveAccount(pool, NAME, ACTIVATION_PHRASE(NAME, env), 'test');
  return id;
}
const tick = (ms = 60_000) => (clock += ms);
const sends = (sim: SimExchange) => sim.calls.filter((c) => c.startsWith('order:'));
const share = (sim: SimExchange) => {
  const px = sim.books.get('BTCUSDT')!.bid;
  const btc = (sim.balances.get('BTC')?.free ?? 0) * px;
  return btc / (btc + (sim.balances.get('USDT')?.free ?? 0));
};
const rows = async (pool: Pool, sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
const state = async (pool: Pool) => (await rows(pool, `SELECT state FROM live_accounts WHERE name=$1`, [NAME]))[0].state;
async function crash(pool: Pool, app: string) {
  await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name=$1`, [app]);
  for (let i = 0; i < 500 && (await pool.query(`SELECT 1 FROM pg_stat_activity WHERE application_name=$1`, [app])).rowCount; i++) await new Promise((r) => setTimeout(r, 10));
}
const waitFor = async (cond: () => boolean) => {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(cond()).toBe(true);
};
/** Every trade the exchange executed is booked exactly once, and the ledger equals the exchange balances. */
async function booksMatch(pool: Pool, sim: SimExchange) {
  const exch = sim.orders.flatMap((o) => o.trades.map((t) => t.id)).sort();
  const booked = (await rows(pool, `SELECT trade_id FROM live_fills ORDER BY trade_id`)).map((r) => Number(r.trade_id)).sort();
  expect(booked).toEqual(exch);
  const ledger = new Map((await rows(pool, `SELECT asset, qty FROM live_ledger`)).map((r) => [r.asset, Number(r.qty)]));
  for (const [asset, b] of sim.balances) expect(ledger.get(asset) ?? 0, `ledger ${asset}`).toBeCloseTo(b.free + b.locked, 8);
}
async function evidence(label: string, pool: Pool, sim: SimExchange, extra: Record<string, unknown> = {}) {
  const flows = (await rows(pool, `SELECT asset, amount, source FROM live_cash_flows ORDER BY id`)).map((r) => `${r.source}:${+Number(r.amount).toFixed(8)} ${r.asset}`);
  const orders = (await rows(pool, `SELECT client_order_id, status, dispatch_pending FROM live_orders ORDER BY id`)).map((r) => `${r.client_order_id}:${r.status}${r.dispatch_pending ? '(grant)' : ''}`);
  const fills = (await rows(pool, `SELECT count(*)::int n, COALESCE(sum(commission),0)::float fee FROM live_fills`))[0];
  console.log(`[evidence] ${label} | sends: ${sends(sim).length} | BTC share ${(share(sim) * 100).toFixed(1)} % | flows [${flows.join(', ')}] | fills ${fills.n} (fees ${fills.fee}) | orders [${orders.join(', ')}]${Object.keys(extra).length ? ` | ${JSON.stringify(extra)}` : ''}`);
}
/** "pg_dump | pg_restore" of the live tables: every row and every sequence position, from one database into the other. */
async function copyDatabase(from: Pool, to: Pool) {
  const tables = (await rows(from, `SELECT table_name t FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND (table_name LIKE 'live_%' OR table_name='system_events')`)).map((r) => r.t);
  const c = await to.connect();
  try {
    await c.query(`SET session_replication_role = replica`); // restore order independent of foreign keys, like pg_restore
    await c.query(`TRUNCATE ${tables.join(', ')} RESTART IDENTITY CASCADE`);
    for (const t of tables) for (const r of await rows(from, `SELECT row_to_json(x) j FROM ${t} x`)) await c.query(`INSERT INTO ${t} SELECT * FROM json_populate_record(null::${t}, $1)`, [r.j]);
    for (const s of await rows(from, `SELECT table_name t, column_name col, pg_get_serial_sequence(table_name, column_name) seq FROM information_schema.columns WHERE table_schema='public' AND (column_default LIKE 'nextval%' OR is_identity='YES')`)) {
      if (!tables.includes(s.t) || !s.seq) continue;
      const max = (await rows(from, `SELECT max(${s.col}) m FROM ${s.t}`))[0].m;
      if (max !== null) await c.query(`SELECT setval($1, $2)`, [s.seq, max]);
    }
  } finally {
    await c.query(`SET session_replication_role = origin`).catch(() => undefined);
    c.release();
  }
}
async function reset(pool: Pool) {
  const t = (await rows(pool, `SELECT table_name t FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name LIKE 'live_%'`)).map((r) => r.t);
  await pool.query(`TRUNCATE ${t.join(', ')} RESTART IDENTITY CASCADE`);
}

describe.skipIf(!URL_A || !URL_B)('restart, crash and migration behaviour of the current engine (simulator)', () => {
  beforeAll(async () => {
    for (const u of [URL_A!, URL_B!]) if (!/test/.test(new URL(u).pathname)) throw new Error('test database URLs must name disposable *test* databases');
    laptop = mkPool(URL_A!, 'laptop-admin');
    cloud = mkPool(URL_B!, 'cloud-admin');
    await migrate(laptop);
    await migrate(cloud);
  });
  afterAll(async () => {
    for (const p of pools) await Promise.race([p.end().catch(() => undefined), new Promise((r) => setTimeout(r, 1000))]);
  });
  beforeEach(async () => {
    clock = T0 + UP_DAYS * DAY + 10 * 60_000; // 00:10 UTC, right after the last uptrend daily close
    await reset(laptop);
    await reset(cloud);
  });

  // ============================================================================================ 1. restart
  describe('1. restart on the same machine', () => {
    it('1a active, shut down without Stop, 3 daily closes missed: resumes by itself and acts only on the CURRENT close', async () => {
      const id = await account(laptop);
      const sim = mkSim();
      sim.deposit('USDT', 1000);
      const before = mkEngine(mkPool(URL_A!, 'run1'), sim, id);
      await before.cycle('schedule');
      expect(sends(sim)).toHaveLength(1);
      expect(share(sim)).toBeGreaterThan(0.98); // uptrend: all BTC
      // Computer off. 3 days pass; the trend breaks on day 141 (and stays broken).
      tick(3 * DAY);
      sim.setBook('BTCUSDT', PX_DOWN, 1);
      const after = mkEngine(mkPool(URL_A!, 'run2'), sim, id); // backend restarted, same database
      const r = await after.cycle('startup');
      await evidence('1a restart after 3 missed closes', laptop, sim, { status: r.status, target: r.target?.share, asOf: r.target && new Date(r.target.asOfDailyClose).toISOString(), notes: r.notes });
      expect(await state(laptop)).toBe('active');
      expect(r.notes.join(' ')).toMatch(/missed interval: .*3 daily close\(s\)\); acting on the current valid target only/);
      expect(r.target?.asOfDailyClose).toBe(T0 + (UP_DAYS + 3) * DAY - HOUR_MS); // the latest close, not the missed ones
      expect(r.target?.share).toBe(0);
      expect(sends(sim)).toHaveLength(2); // one SELL, no replay of each missed close
      expect(share(sim)).toBeLessThan(0.01);
      await booksMatch(laptop, sim);
    });

    it('1a′ production account: resumes after restart only if LIVE_PRODUCTION_ENABLED is still true', async () => {
      const id = await account(laptop, 'production');
      const sim = mkSim();
      sim.deposit('USDT', 1000);
      await mkEngine(mkPool(URL_A!, 'p1'), sim, id, true).cycle('schedule');
      expect(sends(sim)).toHaveLength(1);
      tick(DAY);
      sim.setBook('BTCUSDT', PX_DOWN, 1);
      const gateOff = await mkEngine(mkPool(URL_A!, 'p2'), sim, id, false).cycle('startup');
      expect(gateOff.status).toBe('BLOCKED');
      expect(gateOff.waitingFor).toMatch(/LIVE_PRODUCTION_ENABLED is not true\) — 1 order\(s\) planned, not sent/);
      expect(sends(sim)).toHaveLength(1);
      tick();
      const gateOn = await mkEngine(mkPool(URL_A!, 'p3'), sim, id, true).cycle('startup');
      await evidence('1a′ production restart', laptop, sim, { gateOff: gateOff.status, gateOn: gateOn.status });
      expect(sends(sim)).toHaveLength(2);
      expect(await state(laptop)).toBe('active');
    });

    it('1b Stop → Paused before shutdown: stays paused after restart, sends nothing until Start', async () => {
      const id = await account(laptop);
      const sim = mkSim();
      sim.deposit('USDT', 1000);
      await mkEngine(mkPool(URL_A!, 'run1'), sim, id).cycle('schedule');
      expect(await setLivePause(laptop, id, true, 'stopped from the dashboard')).toBe('paused');
      tick(3 * DAY);
      sim.setBook('BTCUSDT', PX_DOWN, 1);
      const e = mkEngine(mkPool(URL_A!, 'run2'), sim, id);
      const r = await e.cycle('startup');
      expect(r.status).toBe('PAUSED');
      expect(r.waitingFor).toMatch(/^paused: stopped from the dashboard — 1 order\(s\) planned, not sent/);
      tick();
      expect((await e.cycle('schedule')).status).toBe('PAUSED');
      expect(sends(sim)).toHaveLength(1);
      expect(await state(laptop)).toBe('paused');
      expect(await setLivePause(laptop, id, false, 'Start')).toBe('active'); // what Start does for an activated account
      tick();
      const started = await e.cycle('schedule');
      await evidence('1b paused across restart, then Start', laptop, sim, { paused: r.status, afterStart: started.status });
      expect(sends(sim)).toHaveLength(2);
      expect(share(sim)).toBeLessThan(0.01);
    });
  });

  // ============================================================================================ 2. outstanding order
  describe('2. crash with an outstanding order, then restart', () => {
    /** Account at a 40 % cap, 100 USDT deposited, worker A dies inside its order call. Returns the restarted engine. */
    async function crashDuringOrder(sim: SimExchange, arm: () => void, arrived: () => boolean) {
      const id = await account(laptop, 'sim', 0.4);
      await mkEngine(laptop, sim, id).cycle('zero-start');
      tick();
      sim.deposit('USDT', 100);
      arm();
      void mkEngine(mkPool(URL_A!, 'dying'), sim, id).cycle('schedule'); // never returns
      await waitFor(arrived);
      await crash(laptop, 'dying');
      tick(5 * 60_000);
      const local = (await rows(laptop, `SELECT client_order_id, status, dispatch_pending, send_outcome FROM live_orders`))[0];
      return { id, local, e: mkEngine(mkPool(URL_A!, 'restarted'), sim, id) };
    }

    it('2a order FILLED while the backend was down (not in openOrders): found by client id, fills + fees booked once, no duplicate', async () => {
      const sim = mkSim();
      let openOrdersCalls = 0;
      const oo = sim.openOrders.bind(sim);
      sim.openOrders = async () => (openOrdersCalls++, oo());
      const { local, e } = await crashDuringOrder(sim, () => (sim.hangAfterNextAccept = true), () => sim.orders.length === 1);
      expect(local).toMatchObject({ status: 'SUBMITTING', dispatch_pending: true, send_outcome: null }); // what the crash leaves
      expect((await sim.openOrders()).length).toBe(0); // a filled IOC order is not an open order
      const r = await e.cycle('startup');
      tick();
      await e.cycle('schedule');
      await evidence('2a filled while down', laptop, sim, { notes: r.notes });
      expect(r.notes.join(' ')).toMatch(new RegExp(`reconciled ${local.client_order_id}: Binance status FILLED`));
      expect(sim.calls).toContain(`query:${local.client_order_id}`);
      expect(openOrdersCalls).toBe(1); // only the assertion above: the engine never uses openOrders
      expect(sends(sim)).toHaveLength(1);
      const f = await rows(laptop, `SELECT commission, commission_asset FROM live_fills`);
      expect(f).toHaveLength(1);
      expect(Number(f[0].commission)).toBeCloseTo(sim.orders[0].trades[0].commission, 12);
      expect((await rows(laptop, `SELECT source, amount FROM live_cash_flows ORDER BY id`)).map((x) => [x.source, Number(x.amount)])).toEqual([['balance-reconciliation', 100]]);
      expect(share(sim)).toBeLessThan(0.41);
      await booksMatch(laptop, sim);
    });

    it('2b order PARTIALLY filled (IOC remainder expired) while down: partial fill booked first, then one top-up order for the rest', async () => {
      const sim = mkSim();
      const { local, e } = await crashDuringOrder(sim, () => { sim.hangAfterNextAccept = true; sim.nextFillFraction = 0.5; }, () => sim.orders.length === 1);
      const r = await e.cycle('startup');
      tick();
      await e.cycle('schedule');
      await evidence('2b partial while down', laptop, sim, { notes: r.notes });
      const q = sim.calls.indexOf(`query:${local.client_order_id}`);
      const topUp = sim.calls.findIndex((c, i) => i > q && c.startsWith('order:'));
      expect(q).toBeGreaterThan(-1);
      expect(topUp).toBeGreaterThan(q); // the top-up is sized only after the partial fill was booked
      expect(sends(sim)).toHaveLength(2);
      expect(share(sim)).toBeGreaterThan(0.38);
      expect(share(sim)).toBeLessThan(0.41); // not 0.6: the original was not re-sent in full
      await booksMatch(laptop, sim);
    });

    it('2c exchange still reports NEW, then PARTIALLY_FILLED: waits (no order, no cash flow) until final, then books every fill', async () => {
      const sim = mkSim();
      const { local, e } = await crashDuringOrder(sim, () => (sim.hangAfterNextAccept = true), () => sim.orders.length === 1);
      // Not reachable with LIMIT IOC on Binance (IOC is final at matching); forced here to test the engine's handling.
      const real = sim.queryOrder.bind(sim);
      let view: 'NEW' | 'PARTIALLY_FILLED' | 'real' = 'NEW';
      sim.queryOrder = async (s: string, cid: string) => {
        const st = await real(s, cid);
        if (!st || view === 'real') return st;
        return { ...st, status: view, executedQty: view === 'NEW' ? 0 : st.executedQty / 2, cummulativeQuoteQty: view === 'NEW' ? 0 : st.cummulativeQuoteQty / 2 } as OrderState;
      };
      const r1 = await e.cycle('startup');
      tick();
      view = 'PARTIALLY_FILLED';
      const r2 = await e.cycle('schedule');
      expect([r1.status, r2.status]).toEqual(['WAITING', 'WAITING']);
      expect(r2.waitingFor).toMatch(new RegExp(`${local.client_order_id}: PARTIALLY_FILLED; waiting for final status`));
      expect(sends(sim)).toHaveLength(1);
      expect(await rows(laptop, `SELECT 1 FROM live_fills`)).toHaveLength(0);
      tick();
      view = 'real';
      await e.cycle('schedule');
      await evidence('2c open then final', laptop, sim, { r1: r1.waitingFor, r2: r2.waitingFor });
      expect(sends(sim)).toHaveLength(1);
      await booksMatch(laptop, sim);
    });

    it('2d crash after the dispatch grant, request never reached Binance: waits indefinitely, never retries; Pause stays pending, Start refused', async () => {
      const sim = mkSim();
      let reached = false;
      const { id, local, e } = await crashDuringOrder(sim, () => (sim.beforeNewOrder = () => ((reached = true), new Promise<void>(() => undefined))), () => reached);
      sim.beforeNewOrder = null;
      expect(sim.orders).toHaveLength(0);
      expect(local).toMatchObject({ status: 'SUBMITTING', dispatch_pending: true, send_outcome: null });
      const seen: string[] = [];
      for (let k = 0; k < 4; k++) {
        const r = await e.cycle('schedule');
        seen.push(r.status);
        tick(12 * HOUR_MS);
      }
      const last = await e.cycle('schedule');
      await evidence('2d never reached Binance', laptop, sim, { statuses: seen, waiting: last.waitingFor });
      expect(seen).toEqual(['WAITING', 'WAITING', 'WAITING', 'WAITING']);
      expect(last.waitingFor).toMatch(/acceptance cannot be excluded.*No order is sent meanwhile/);
      expect(sends(sim)).toHaveLength(0);
      expect(await setLivePause(laptop, id, true, 'Stop')).toBe('pause pending');
      await expect(setLivePause(laptop, id, false, 'Start')).rejects.toThrow(/dispatch authority remains unresolved/);
      expect((await explainLiveOrder(laptop, NAME, local.client_order_id)).released).toBe(false);
    });

    it('2e ack lost, order never arrived (process alive): outcome UNKNOWN, waits indefinitely, no retry; Pause completes', async () => {
      const sim = mkSim();
      const id = await account(laptop, 'sim', 0.4);
      const e = mkEngine(laptop, sim, id);
      await e.cycle('zero-start');
      tick();
      sim.deposit('USDT', 100);
      sim.dropNextRequest = true;
      expect((await e.cycle('schedule')).orders.map((o) => o.status)).toEqual(['UNKNOWN']);
      const seen: string[] = [];
      for (let k = 0; k < 3; k++) {
        tick(12 * HOUR_MS);
        seen.push((await e.cycle('schedule')).status);
      }
      await evidence('2e unknown outcome', laptop, sim, { statuses: seen });
      expect(seen).toEqual(['WAITING', 'WAITING', 'WAITING']);
      expect(sends(sim)).toHaveLength(1);
      expect(await setLivePause(laptop, id, true, 'Stop')).toBe('paused'); // the call returned: no grant outstanding
    });
  });

  // ============================================================================================ 3. laptop → cloud
  describe('3. laptop → cloud', () => {
    it('3a migrated database, laptop crashed with a filled order outstanding: cloud books it once, no duplicate', async () => {
      const sim = mkSim();
      const id = await account(laptop, 'sim', 0.4);
      await mkEngine(laptop, sim, id).cycle('zero-start');
      tick();
      sim.deposit('USDT', 100);
      sim.hangAfterNextAccept = true;
      void mkEngine(mkPool(URL_A!, 'laptop-worker'), sim, id).cycle('schedule');
      await waitFor(() => sim.orders.length === 1);
      await crash(laptop, 'laptop-worker'); // laptop shut down mid-request
      await copyDatabase(laptop, cloud);
      tick(30 * 60_000);
      const r = await mkEngine(mkPool(URL_B!, 'cloud-worker'), sim, id).cycle('startup');
      await evidence('3a cloud after migration', cloud, sim, { status: r.status, notes: r.notes });
      expect(r.notes.join(' ')).toMatch(/reconciled bt1x2l0: Binance status FILLED/);
      expect(sends(sim)).toHaveLength(1);
      expect(share(sim)).toBeLessThan(0.41);
      await booksMatch(cloud, sim);
    });

    it('3a′ migrated database copied while ACTIVE: cloud trades on its first cycle without any click', async () => {
      const sim = mkSim();
      const id = await account(laptop);
      sim.deposit('USDT', 1000);
      await mkEngine(laptop, sim, id).cycle('schedule');
      await copyDatabase(laptop, cloud);
      tick(DAY);
      sim.setBook('BTCUSDT', PX_DOWN, 1);
      const r = await mkEngine(mkPool(URL_B!, 'cloud-worker'), sim, id).cycle('startup');
      expect(await state(cloud)).toBe('active');
      expect(r.status).toBe('DONE');
      expect(sends(sim)).toHaveLength(2);
    });

    it('3a″ migrated database copied while PAUSED: cloud stays paused until Start', async () => {
      const sim = mkSim();
      const id = await account(laptop);
      sim.deposit('USDT', 1000);
      await mkEngine(laptop, sim, id).cycle('schedule');
      await setLivePause(laptop, id, true, 'migrating');
      await copyDatabase(laptop, cloud);
      tick(DAY);
      sim.setBook('BTCUSDT', PX_DOWN, 1);
      const r = await mkEngine(mkPool(URL_B!, 'cloud-worker'), sim, id).cycle('startup');
      expect(r.status).toBe('PAUSED');
      expect(sends(sim)).toHaveLength(1);
      await booksMatch(cloud, sim);
    });

    it('3b same key, FRESH database: history restarts as a "starting contribution", and client order ids are reused', async () => {
      const sim = mkSim();
      const idA = await account(laptop, 'sim', 0.4);
      const eA = mkEngine(laptop, sim, idA);
      await eA.cycle('zero-start');
      tick();
      sim.deposit('USDT', 100);
      await eA.cycle('schedule');
      const laptopCids = (await rows(laptop, `SELECT client_order_id FROM live_orders`)).map((r) => r.client_order_id);
      // Cloud: fresh database, same key, an hour later (same daily close, so H2 still wants 40 %).
      tick(HOUR_MS);
      const idB = await account(cloud, 'sim', 0.4);
      const eB = mkEngine(mkPool(URL_B!, 'cloud-worker'), sim, idB);
      const first = await eB.cycle('startup');
      const flows1 = (await rows(cloud, `SELECT source, asset, amount FROM live_cash_flows ORDER BY id`)).map((r) => `${r.source} ${+Number(r.amount).toFixed(8)} ${r.asset}`);
      expect(flows1.every((f) => f.startsWith('initial'))).toBe(true); // the laptop's 100 USDT deposit and its trade are gone
      const laptopTrades = sim.orders.slice(0, 1).flatMap((o) => o.trades.map((t) => t.id));
      expect((await rows(cloud, `SELECT trade_id FROM live_fills`)).map((r) => Number(r.trade_id))).not.toContain(laptopTrades[0]); // laptop's fills unknown
      expect(first.notes.join(' ')).not.toMatch(/reconciled/);
      const firstSends = first.orders.map((o) => o.clientOrderId);
      // The cloud's next order gets the same client id the laptop already used on this Binance account.
      tick();
      sim.deposit('USDT', 50);
      sim.dropNextRequest = true; // and its request is lost
      const second = await eB.cycle('schedule');
      const cloudCid = second.orders[0]?.clientOrderId;
      tick();
      const third = await eB.cycle('schedule');
      tick();
      const fourth = await eB.cycle('schedule');
      await evidence('3b fresh DB with reused client id', cloud, sim, { laptopCids, firstSends, cloudCid, flows1, third: [third.status, third.waitingFor, third.notes], fourth: [fourth.status, fourth.waitingFor] });
      expect(laptopCids).toContain(cloudCid);
      // The lookup by client id returns the LAPTOP's old order, which the cloud then books as the outcome of its own.
      const cloudFills = (await rows(cloud, `SELECT f.trade_id, o.client_order_id FROM live_fills f JOIN live_orders o ON o.id=f.order_id`)).map((r) => `${r.client_order_id}:${r.trade_id}`);
      expect(cloudFills).toContain(`${cloudCid}:${laptopTrades[0]}`);
    });

    it('3c laptop and cloud on the SAME database at the same time: the advisory lock lets one worker trade', async () => {
      const sim = mkSim();
      const id = await account(laptop, 'sim', 0.4);
      const eL = mkEngine(mkPool(URL_A!, 'laptop'), sim, id);
      const eC = mkEngine(mkPool(URL_A!, 'cloud-same-db'), sim, id);
      await eL.cycle('zero-start');
      tick();
      sim.deposit('USDT', 100);
      const rs = await Promise.all([eL.cycle('laptop'), eC.cycle('cloud')]);
      tick();
      await Promise.all([eL.cycle('laptop'), eC.cycle('cloud')]);
      await evidence('3c same DB overlap', laptop, sim, { statuses: rs.map((r) => r.status) });
      expect(sends(sim)).toHaveLength(1);
      expect(share(sim)).toBeLessThan(0.41);
      await booksMatch(laptop, sim);
    });

    it('3d laptop and cloud on SEPARATE databases (copied) at the same time: both trade the same balance', async () => {
      const sim = mkSim();
      const id = await account(laptop, 'sim', 0.4);
      await mkEngine(laptop, sim, id).cycle('zero-start');
      await copyDatabase(laptop, cloud);
      const eL = mkEngine(mkPool(URL_A!, 'laptop'), sim, id);
      const eC = mkEngine(mkPool(URL_B!, 'cloud'), sim, id);
      tick();
      sim.deposit('USDT', 100);
      const rs = await Promise.all([eL.cycle('laptop'), eC.cycle('cloud')]);
      const afterBuy = share(sim);
      const buys = sends(sim).length;
      tick();
      const later = await Promise.all([eL.cycle('laptop'), eC.cycle('cloud')]);
      await evidence('3d separate DBs (laptop view)', laptop, sim, { statuses: rs.map((r) => r.status), later: later.map((r) => [r.status, r.notes]) });
      await evidence('3d separate DBs (cloud view)', cloud, sim);
      console.log(`[evidence] 3d BTC share after the doubled buy ${(afterBuy * 100).toFixed(1)} % (${buys} orders), after the next cycle ${(share(sim) * 100).toFixed(1)} % (${sends(sim).length} orders)`);
      expect(buys).toBe(2); // one deposit, two purchases
      expect(afterBuy).toBeGreaterThan(0.6); // the 40 % cap overshot
      expect(share(sim)).toBeLessThan(0.05); // then both see each other's fill as a deposit and both sell: 40 % target undershot
      const fake = await rows(cloud, `SELECT asset, amount FROM live_cash_flows WHERE source='balance-reconciliation' AND asset='BTC'`);
      expect(fake.length).toBeGreaterThan(0); // the other instance's fill booked as a BTC deposit
    });
  });
});
