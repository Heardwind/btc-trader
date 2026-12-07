/**
 * Regression tests for the three high-severity live-execution defects (docs/LIVE.md §7):
 *   1. two workers record the same deposit and both buy;
 *   2. a lost acknowledgement / incomplete trade list books an order without its fills and turns the trade into
 *      fake deposits and withdrawals (or a replacement order);
 *   3. an order is sent after Pause reported success.
 *
 * They drive the real LiveEngine, the real schema and the real H2 strategy against the in-memory SimExchange, on a
 * DISPOSABLE Postgres database given by LIVE_TEST_DATABASE_URL (skipped when unset; refuses names without "test").
 * The Pause tests run the real CLI (`dist/live/cli.js pause|resume`) in a separate OS process: build first.
 *
 *   docker run -d --rm --name btc-livefix-pg -p 127.0.0.1:5436:5432 -e POSTGRES_USER=fix -e POSTGRES_PASSWORD=fix \
 *     -e POSTGRES_DB=fix --tmpfs /var/lib/postgresql/data postgres:17
 *   docker exec btc-livefix-pg psql -U fix -c "create database livefix_test"
 *   cd server && pnpm build && LIVE_TEST_DATABASE_URL=postgres://fix:fix@127.0.0.1:5436/livefix_test pnpm exec vitest run test/live-exec.test.ts
 */
import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate';
import { ACTIVATION_PHRASE, activateLiveAccount, createLiveAccount, setLivePause } from '../src/live/accounts';
import { LiveEngine } from '../src/live/live-engine';
import { Leg } from '../src/live/live-planner';
import { SimExchange } from '../src/live/sim-exchange';
import { Bar, HOUR_MS } from '../src/strategy/types';

const DB_URL = process.env.LIVE_TEST_DATABASE_URL;
const DAY = 24 * HOUR_MS;
const T0 = Date.UTC(2026, 0, 1);
const NDAYS = 140;
// Steady uptrend: H2 (close > 100-day SMA) wants 100 % BTC; the account's 40 % exposure cap limits it to 40 %.
const BARS: Bar[] = Array.from({ length: NDAYS * 24 }, (_, i) => {
  const c = 30_000 + i * 5;
  return { openTime: T0 + i * HOUR_MS, open: c, high: c, low: c, close: c, volume: 1, quoteVolume: c, takerBuyBase: 0.5 };
});
const PX = BARS[BARS.length - 1].close;
const CAP = 0.4;
const NAME = 'exec-test';
const SERVER_DIR = join(__dirname, '..');

let admin: Pool;
let clock = 0;
const pools: Pool[] = [];

function mkPool(name: string) {
  const p = new Pool({ connectionString: DB_URL, application_name: name, max: 4 });
  p.on('error', () => undefined); // a terminated session (simulated crash) must not kill the test runner
  pools.push(p);
  return p;
}
function mkSim() {
  const sim = new SimExchange();
  sim.now = () => clock;
  sim.setBook('BTCUSDT', PX, 1);
  sim.setBook('BTCUSDC', PX * 1.0002, 2);
  sim.setBook('USDCUSDT', 0.9999, 1);
  return sim;
}
function mkEngine(pool: Pool, sim: SimExchange, id: number, beforeDispatch?: (cid: string, leg: Leg) => Promise<void>) {
  return new LiveEngine(pool, sim, id, { loadBars: async (f, t) => BARS.filter((b) => b.openTime >= f && b.openTime <= t), now: () => clock, hooks: { beforeDispatch } });
}
async function newAccount() {
  const id = await createLiveAccount(admin, { name: NAME, environment: 'sim', strategyId: 'trend_sma100d@1', limits: { maxExposure: CAP } });
  await activateLiveAccount(admin, NAME, ACTIVATION_PHRASE(NAME, 'sim'), 'test');
  return id;
}
const tick = (ms = 60_000) => (clock += ms);
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

/** Run the real CLI in a separate OS process against the disposable database. */
function cli(args: string[]): Promise<{ code: number | null; out: string; doneAt: number }> {
  return new Promise((resolve) => {
    const ch = spawn(process.execPath, ['dist/live/cli.js', ...args], { cwd: SERVER_DIR, env: { PATH: process.env.PATH, DATABASE_URL: DB_URL, TRADING_MODE: 'PAPER' } });
    let out = '';
    ch.stdout.on('data', (d) => (out += d));
    ch.stderr.on('data', (d) => (out += d));
    ch.on('close', (code) => resolve({ code, out, doneAt: Date.now() }));
  });
}

async function deposits(id: number) {
  return (await admin.query(`SELECT asset, amount, source FROM live_cash_flows WHERE account_id=$1 ORDER BY id`, [id])).rows.map((r) => ({ asset: r.asset, amount: +Number(r.amount).toFixed(8), source: r.source }));
}
async function fills(id: number) {
  return (await admin.query(`SELECT f.trade_id, f.qty, o.client_order_id, o.executed_qty FROM live_fills f JOIN live_orders o ON o.id=f.order_id WHERE f.account_id=$1 ORDER BY f.trade_id`, [id])).rows;
}
/** Every trade the simulated exchange executed is booked exactly once, and the ledger equals the exchange balances. */
async function expectBooksMatchExchange(id: number, sim: SimExchange) {
  const simTrades = sim.orders.flatMap((o) => o.trades.map((t) => t.id)).sort();
  const booked = (await fills(id)).map((f) => Number(f.trade_id)).sort();
  expect(booked).toEqual(simTrades);
  const ledger = new Map<string, number>((await admin.query(`SELECT asset, qty FROM live_ledger WHERE account_id=$1`, [id])).rows.map((r) => [r.asset, r.qty]));
  for (const [asset, b] of sim.balances) expect(ledger.get(asset) ?? 0, `ledger ${asset}`).toBeCloseTo(b.free + b.locked, 8);
}
const btcShare = (sim: SimExchange) => {
  const btc = (sim.balances.get('BTC')?.free ?? 0) * PX;
  const usdt = sim.balances.get('USDT')?.free ?? 0;
  const usdc = sim.balances.get('USDC')?.free ?? 0;
  return btc / (btc + usdt + usdc);
};
const executed = (sim: SimExchange) => sim.orders.filter((o) => o.executedQty > 0);
const sentOrders = (sim: SimExchange) => sim.calls.filter((c) => c.startsWith('order:'));
/** One evidence line per test, printed before the assertions so before/after runs can be compared. */
async function evidence(label: string, id: number, sim: SimExchange, extra: Record<string, unknown> = {}) {
  const flows = (await admin.query(`SELECT asset, amount FROM live_cash_flows WHERE account_id=$1 ORDER BY id`, [id])).rows.map((r) => `${+Number(r.amount).toFixed(8)} ${r.asset}`);
  const orders = (await admin.query(`SELECT client_order_id, status FROM live_orders WHERE account_id=$1 ORDER BY id`, [id])).rows.map((r) => `${r.client_order_id}:${r.status}`);
  console.log(`[evidence] ${label} | sent to exchange: ${sentOrders(sim).length} | executed: ${executed(sim).length} | BTC share: ${(btcShare(sim) * 100).toFixed(1)} % | recorded flows: [${flows.join(', ')}] | booked fills: ${(await fills(id)).length} of ${sim.orders.flatMap((o) => o.trades).length} | local orders: [${orders.join(', ')}]${Object.keys(extra).length ? ` | ${JSON.stringify(extra)}` : ''}`);
}

describe.skipIf(!DB_URL)('live execution regressions (disposable DB + simulator)', () => {
  beforeAll(async () => {
    if (!/test/.test(new URL(DB_URL!).pathname)) throw new Error('LIVE_TEST_DATABASE_URL must name a disposable *test* database');
    admin = mkPool('admin');
    await migrate(admin);
  });
  afterAll(async () => {
    // A "crashed" worker's pool still has a checked-out client (its request never returned): do not wait for it.
    for (const p of pools) await Promise.race([p.end().catch(() => undefined), new Promise((r) => setTimeout(r, 1000))]);
  });
  beforeEach(async () => {
    clock = T0 + NDAYS * DAY + 10 * 60_000; // 00:10 UTC, right after the last daily close in BARS
    await admin.query(`TRUNCATE live_fills, live_orders, live_cash_flows, live_ledger, live_equity, live_cycles, live_accounts RESTART IDENTITY CASCADE`);
  });

  // ------------------------------------------------------------------------------------------------ bug 1
  describe('1. concurrent workers and deposit recognition', () => {
    it('two workers see the same 100 USDT deposit: one contribution, one purchase, exposure stays at the 40 % cap', async () => {
      const id = await newAccount();
      const sim = mkSim();
      await mkEngine(admin, sim, id).cycle('zero-start'); // ledger initialised at zero: the next increase is a deposit
      tick();
      sim.deposit('USDT', 100);
      const eA = mkEngine(mkPool('workerA'), sim, id);
      const eB = mkEngine(mkPool('workerB'), sim, id);
      // Interleave: hold every worker at the account read until both are there (or one has finished without it).
      const gate = deferred();
      const both = deferred();
      let arrived = 0;
      sim.beforeAccount = async () => {
        if (++arrived >= 2) both.resolve();
        await gate.promise;
      };
      const ra = eA.cycle('worker-a');
      const rb = eB.cycle('worker-b');
      await Promise.race([both.promise, ra, rb]);
      sim.beforeAccount = null;
      gate.resolve();
      await Promise.all([ra, rb]);
      await evidence('1a right after the two concurrent cycles', id, sim);
      const shareAfterRace = btcShare(sim);
      tick();
      await eA.cycle('settle');
      await evidence('1a two workers', id, sim);

      expect(shareAfterRace).toBeLessThan(0.41); // exposure never exceeded the 40 % cap
      expect(await deposits(id)).toEqual([{ asset: 'USDT', amount: 100, source: 'balance-reconciliation' }]);
      expect(executed(sim)).toHaveLength(1);
      expect(btcShare(sim)).toBeGreaterThan(0.38);
      expect(btcShare(sim)).toBeLessThan(0.41);
      await expectBooksMatchExchange(id, sim);
    });

    it('worker crashes after Binance accepted its order but before recording it; the other worker neither re-buys nor books a deposit', async () => {
      const id = await newAccount();
      const sim = mkSim();
      await mkEngine(admin, sim, id).cycle('zero-start');
      tick();
      sim.deposit('USDT', 100);
      const poolA = mkPool('crashA');
      const eA = mkEngine(poolA, sim, id);
      const eB = mkEngine(mkPool('workerB'), sim, id);
      sim.hangAfterNextAccept = true;
      void eA.cycle('worker-a'); // never returns: its order is accepted, then the process "dies"
      for (let i = 0; i < 200 && !sim.orders.length; i++) await new Promise((r) => setTimeout(r, 10));
      expect(sim.orders).toHaveLength(1);
      await eB.cycle('worker-b-while-a-hangs'); // concurrent worker while A is still mid-request
      // Process death: every database session of worker A ends.
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='crashA'`);
      // pg_terminate_backend only signals: wait until the session (and its advisory lock) is really gone.
      for (let i = 0; i < 500 && (await admin.query(`SELECT 1 FROM pg_stat_activity WHERE application_name='crashA'`)).rowCount; i++) await new Promise((r) => setTimeout(r, 10));
      tick();
      await eB.cycle('worker-b-after-crash');
      tick();
      await eB.cycle('worker-b-settle');
      await evidence('1b crash after accept', id, sim);

      expect(await deposits(id)).toEqual([{ asset: 'USDT', amount: 100, source: 'balance-reconciliation' }]);
      expect(executed(sim)).toHaveLength(1);
      expect(btcShare(sim)).toBeLessThan(0.41);
      await expectBooksMatchExchange(id, sim);
    });

    it('two genuine deposits of the same amount are both recognised (also when two workers run)', async () => {
      const id = await newAccount();
      const sim = mkSim();
      const eA = mkEngine(mkPool('workerA'), sim, id);
      const eB = mkEngine(mkPool('workerB'), sim, id);
      await eA.cycle('zero-start');
      tick();
      sim.deposit('USDT', 100);
      await eA.cycle('first');
      tick();
      sim.deposit('USDT', 100);
      await Promise.all([eA.cycle('second-a'), eB.cycle('second-b')]);
      tick();
      await eB.cycle('settle');
      await evidence('1c two equal deposits', id, sim);

      expect(await deposits(id)).toEqual([
        { asset: 'USDT', amount: 100, source: 'balance-reconciliation' },
        { asset: 'USDT', amount: 100, source: 'balance-reconciliation' },
      ]);
      expect(executed(sim)).toHaveLength(2);
      expect(btcShare(sim)).toBeGreaterThan(0.38);
      expect(btcShare(sim)).toBeLessThan(0.41);
      await expectBooksMatchExchange(id, sim);
    });
  });

  // ------------------------------------------------------------------------------------------------ bug 2
  describe('2. lost acknowledgement and incomplete fills', () => {
    it('order invisible for 150 s after a lost ack: no replacement, no fake flows, booked once it appears', async () => {
      const id = await newAccount();
      const sim = mkSim();
      const e = mkEngine(admin, sim, id);
      await e.cycle('zero-start');
      tick();
      sim.deposit('USDT', 100);
      sim.loseNextAck = true;
      sim.visibilityDelayMs = 150_000;
      expect((await e.cycle('deposit')).orders.map((o) => o.status)).toEqual(['UNKNOWN']);
      for (const dt of [30_000, 40_000, 30_000, 40_000]) {
        tick(dt); // +30 s, +70 s, +100 s, +140 s after submission: still not visible
        const r = await e.cycle('poll');
        if (r.status !== 'WAITING') await evidence(`2a at +${(clock - T0 - NDAYS * DAY - 10 * 60_000 - 60_000) / 1000} s`, id, sim, { status: r.status, flows: r.flows });
        expect(r.status).toBe('WAITING');
        expect(sentOrders(sim)).toHaveLength(1);
      }
      tick(20_000); // +160 s: visible
      await e.cycle('visible');
      tick();
      await e.cycle('settle');
      await evidence('2a delayed visibility', id, sim);

      expect(sentOrders(sim)).toHaveLength(1);
      expect(await deposits(id)).toEqual([{ asset: 'USDT', amount: 100, source: 'balance-reconciliation' }]);
      await expectBooksMatchExchange(id, sim);
    });

    it('empty, then partial, then duplicated trade lists across a restart: every fill booked once, never a deposit or withdrawal', async () => {
      const id = await newAccount();
      const sim = mkSim();
      sim.tradesPerOrder = 3;
      let view: 'empty' | 'partial' | 'full-with-duplicates' = 'empty';
      sim.tradeView = (_id, t) => (view === 'empty' ? [] : view === 'partial' ? [t[0], t[0]] : [t[2], ...t, t[1], t[0]]);
      let e = mkEngine(admin, sim, id);
      await e.cycle('zero-start');
      tick();
      sim.deposit('USDT', 100);
      sim.loseNextAck = true;
      expect((await e.cycle('deposit')).orders.map((o) => o.status)).toEqual(['UNKNOWN']);

      tick(30_000);
      const r1 = await e.cycle('empty-trade-list'); // Binance says FILLED, but no trade is listed yet
      await evidence('2b after empty trade list', id, sim, { status: r1.status });
      expect(r1.flows).toEqual([]);
      expect(r1.status).toBe('WAITING');
      expect(await fills(id)).toHaveLength(0);

      view = 'partial';
      tick(30_000);
      const r2 = await e.cycle('partial-trade-list');
      expect(r2.flows).toEqual([]);
      expect(r2.status).toBe('WAITING');
      expect(await fills(id)).toHaveLength(1);

      e = mkEngine(mkPool('restarted'), sim, id); // process restart: state only from Postgres
      view = 'full-with-duplicates';
      tick(30_000);
      await e.cycle('after-restart');
      tick();
      const r4 = await e.cycle('settle');
      await evidence('2b after restart + full list with duplicates', id, sim);

      expect(r4.flows).toEqual([]);
      expect(sentOrders(sim)).toHaveLength(1);
      const f = await fills(id);
      expect(f).toHaveLength(3);
      expect(f.reduce((s, x) => s + x.qty, 0)).toBeCloseTo(f[0].executed_qty, 10);
      expect(await deposits(id)).toEqual([{ asset: 'USDT', amount: 100, source: 'balance-reconciliation' }]);
      await expectBooksMatchExchange(id, sim);
    });

    it('acknowledged order whose fills arrive twice (response + repeated trade list) is booked once', async () => {
      const id = await newAccount();
      const sim = mkSim();
      sim.tradesPerOrder = 2;
      sim.tradeView = (_id, t) => [...t, ...t];
      const e = mkEngine(admin, sim, id);
      await e.cycle('zero-start');
      tick();
      sim.deposit('USDT', 100);
      await e.cycle('deposit');
      tick();
      await e.cycle('again');
      await evidence('2c duplicate delivery', id, sim);
      expect(await fills(id)).toHaveLength(2);
      expect(sentOrders(sim)).toHaveLength(1);
      expect(await deposits(id)).toHaveLength(1);
      await expectBooksMatchExchange(id, sim);
    });
  });

  // ------------------------------------------------------------------------------------------------ bug 3
  describe('3. Pause and dispatch', () => {
    beforeAll(() => {
      if (!existsSync(join(SERVER_DIR, 'dist/live/cli.js'))) throw new Error('build first: pnpm build (the Pause tests run dist/live/cli.js in a separate process)');
    });

    for (const path of ['rebalance (USDT → BTC)', 'conversion (USDC → BTC)'] as const) {
      it(`worker stopped right before dispatching a ${path}; Pause confirmed from another process; released worker sends nothing`, async () => {
        const id = await newAccount();
        const sim = mkSim();
        const reached = deferred();
        const release = deferred();
        let held = false;
        const e = mkEngine(admin, sim, id, async () => {
          if (held) return;
          held = true;
          reached.resolve();
          await release.promise;
        });
        await e.cycle('zero-start');
        tick();
        if (path.startsWith('conversion')) sim.deposit('USDC', 30);
        else sim.deposit('USDT', 100);
        const run = e.cycle('race');
        await reached.promise;
        const p = await cli(['pause', '--name', NAME, '--reason', 'race test']);
        expect(p.code, p.out).toBe(0);
        release.resolve();
        const r = await run;
        await evidence(`3 race (${path})`, id, sim, { returned: r.orders.map((o) => o.status) });

        expect(sentOrders(sim)).toEqual([]);
        expect(r.orders.every((o) => o.status === 'NOT_SENT')).toBe(true);
        // Resume: the account trades again.
        expect((await cli(['resume', '--name', NAME])).code).toBe(0);
        tick();
        await e.cycle('after-resume');
        expect(sentOrders(sim).length).toBeGreaterThan(0);
        await expectBooksMatchExchange(id, sim);
      });
    }

    it('Pause while an earlier order awaits confirmation: it is still reconciled; nothing new is sent until Resume', async () => {
      const id = await newAccount();
      const sim = mkSim();
      const e = mkEngine(admin, sim, id);
      await e.cycle('zero-start');
      tick();
      sim.deposit('USDT', 100);
      sim.loseNextAck = true;
      expect((await e.cycle('deposit')).orders.map((o) => o.status)).toEqual(['UNKNOWN']);
      expect((await cli(['pause', '--name', NAME, '--reason', 'awaiting confirmation'])).code).toBe(0);
      sim.deposit('USDT', 50);
      tick(30_000);
      const r = await e.cycle('paused');
      await evidence('3c paused with an order awaiting confirmation', id, sim, { status: r.status });
      expect(r.status).toBe('PAUSED');
      expect(sentOrders(sim)).toHaveLength(1);
      expect(await fills(id)).toHaveLength(1); // the earlier order was reconciled and booked while paused
      expect((await deposits(id)).map((d) => d.amount)).toEqual([100, 50]);
      await expectBooksMatchExchange(id, sim);
      expect((await cli(['resume', '--name', NAME])).code).toBe(0);
      tick();
      await e.cycle('resumed');
      expect(sentOrders(sim)).toHaveLength(2);
      await expectBooksMatchExchange(id, sim);
    });

    it('Pause issued during a dispatch grant reports pending until the worker cannot initiate the send', async () => {
      const id = await newAccount();
      const sim = mkSim();
      const e = mkEngine(admin, sim, id);
      await e.cycle('zero-start');
      tick();
      sim.deposit('USDT', 100);
      const inSend = deferred();
      const releaseSend = deferred();
      const sentAt: number[] = [];
      sim.beforeNewOrder = async () => {
        inSend.resolve();
        await releaseSend.promise;
        sentAt.push(Date.now());
      };
      const run = e.cycle('in-flight');
      await inSend.promise;
      const pause = cli(['pause', '--name', NAME, '--reason', 'in flight']);
      await new Promise((r) => setTimeout(r, 2500)); // give Pause ample time to commit if nothing stops it
      releaseSend.resolve();
      await run;
      const p = await pause;
      await evidence('3d pause during in-flight send', id, sim, { orderSentMsBeforePauseReturned: p.doneAt - (sentAt[0] ?? NaN) });
      expect(p.code, p.out).toBe(0);
      expect(sentAt).toHaveLength(1);
      if (sentAt[0] >= p.doneAt) expect(p.out).toContain('pause pending');
      sim.beforeNewOrder = null;
      sim.deposit('USDT', 100);
      tick();
      await e.cycle('after-pause');
      expect(sentOrders(sim)).toHaveLength(1);
      await expectBooksMatchExchange(id, sim);
    });
  });
});

// Keep the in-process pause helper referenced (used by the scenario script); the tests above use the CLI process.
void setLivePause;
