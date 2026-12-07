// Regression cases for the two execution blockers found in the review of 5ab7ae68:
//   B1  a stale (pre-trade) account snapshot right after a booked fill
//   B2  unsafe resolve-no-order (old worker can still dispatch; accepted order temporarily invisible) and the
//       supported recovery for a request proven never sent
// Disposable PostgreSQL only (database name must end in blockers_test). Workers are separate OS processes running the
// normal scheduler (review/worker.cjs → LiveService.tick); operator commands run the real CLI. The exchange is a
// SimExchange in this process. Each check is recorded; the process exits 1 if any check fails.
require('reflect-metadata');
const net = require('node:net');
const { fork, execFile } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { Pool } = require('pg');
const { migrate } = require('../dist/db/migrate');
const { upsertCandles } = require('../dist/db/candles');
const { SimExchange } = require('../dist/live/sim-exchange');
const { LiveService } = require('../dist/live/live.controller');
const { createLiveAccount, activateLiveAccount, ACTIVATION_PHRASE } = require('../dist/live/accounts');

const URL_ = process.env.DATABASE_URL;
if (!/blockers_test$/.test(new URL(URL_).pathname)) throw new Error('refusing to run outside a *blockers_test database');
const UPGRADE_URL = URL_.replace(/blockers_test$/, 'blockers_upgrade_test');
const PG = new URL(URL_);
const admin = new Pool({ connectionString: URL_, application_name: 'blockers-admin' });
const H = 3600000, MIN = 60000, CAP = 0.4, PX = 42500;
const end = Date.UTC(2026, 5, 1);
const bars = Array.from({ length: 2500 }, (_, i) => { const c = 40000 + i; return { openTime: end - (2500 - i) * H, open: c, high: c, low: c, close: c, volume: 1 }; });
const NAME = 'blk';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const q = async (sql, p, pool = admin) => (await pool.query(sql, p)).rows;

let S;
let workers = [];
const results = [];
const T = () => Math.round(performance.now() - S.t0);
const mark = (what, extra = {}) => S.timeline.push({ t_ms: T(), clock: `+${Math.round((S.clock - S.clock0) / 1000)}s`, what, ...extra });
function check(name, ok, detail) { S.checks.push({ name, ok: !!ok, ...(ok ? {} : { detail }) }); }

function dbProxy() {
  const pairs = new Set();
  let cut = false;
  const srv = net.createServer((c) => {
    const s = net.connect(Number(PG.port), PG.hostname);
    const pair = { c, s, cut };
    pairs.add(pair);
    c.on('data', (d) => { if (!pair.cut) s.write(d); });
    s.on('data', (d) => { if (!pair.cut) c.write(d); });
    c.on('error', () => {}); s.on('error', () => {});
    c.on('close', () => { if (!pair.cut) s.destroy(); pairs.delete(pair); });
    s.on('close', () => { if (!pair.cut) c.destroy(); });
  });
  return {
    listen: () => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port))),
    partition() { cut = true; for (const p of pairs) p.cut = true; },
    heal() { cut = false; for (const p of pairs) if (p.cut) { p.c.destroy(); p.s.destroy(); pairs.delete(p); } },
    close() { for (const p of pairs) { p.c.destroy(); p.s.destroy(); } srv.close(); },
  };
}

function btcShare() {
  const b = (a) => { const x = S.sim.balances.get(a); return x ? x.free + x.locked : 0; };
  const eq = b('BTC') * PX + b('USDT') + b('USDC');
  return eq ? (b('BTC') * PX) / eq : 0;
}

async function worker(name) {
  const proxy = dbProxy();
  const port = await proxy.listen();
  const url = new URL(URL_); url.hostname = '127.0.0.1'; url.port = String(port);
  const proc = fork(require.resolve('./worker.cjs'), [name], { env: { ...process.env, DATABASE_URL: url.toString() }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const w = { name, pid: proc.pid, proc, proxy, wait: null, hook: {} };
  workers.push(w);
  proc.on('message', async (m) => {
    if (m.log) { if (/OBSERVED/.test(m.log)) mark(m.log); return; }
    if (m.event) { S.events.push(m.event); return; }
    if (m.done) { const d = w.wait; w.wait = null; return m.err ? d.reject(new Error(m.err)) : d.resolve(); }
    try {
      let value;
      const [method, args] = [m.method, m.args];
      if (method === 'hook') {
        const h = w.hook[args[0]];
        mark(`${name} reached hook ${args[0]}`);
        if (h) { h.arrived.resolve(); await h.release.promise; }
      } else if (method === 'newOrder') {
        const rec = { worker: name, cid: args[0].newClientOrderId, side: args[0].side, symbol: args[0].symbol, qty: args[0].quantity, at: `+${Math.round((S.clock - S.clock0) / 1000)}s` };
        S.submissions.push(rec);
        try { value = await S.sim.newOrder(...args); rec.result = `${value.status} ${value.executedQty}`; } catch (e) { rec.result = `${e.constructor.name}: ${e.message.slice(0, 70)}`; throw e; } finally { S.peak = Math.max(S.peak, btcShare()); }
        mark(`SIMULATOR newOrder ${rec.cid} ${rec.side} from ${name}: ${rec.result}`);
      } else if (method === 'queryOrder') {
        value = await S.sim.queryOrder(...args);
      } else if (method === 'account') {
        const fresh = await S.sim.account();
        value = S.accountView ? S.accountView(fresh) : fresh;
      } else value = await S.sim[method](...args);
      if (proc.connected) proc.send({ reply: m.rpc, value });
    } catch (e) {
      if (proc.connected) proc.send({ reply: m.rpc, error: { name: e.constructor.name, code: e.code, message: e.message } });
    }
  });
  w.run = (hooks = []) => new Promise((resolve, reject) => { w.wait = { resolve, reject }; proc.send({ tick: 1, now: S.clock, hooks }); });
  w.hold = (h) => (w.hook[h] = { arrived: deferred(), release: deferred() });
  w.stop = async () => { if (proc.exitCode === null && proc.signalCode === null) await new Promise((r) => { proc.once('exit', r); proc.kill('SIGKILL'); }); proxy.close(); };
  return w;
}

async function terminateLock(w) {
  const r = await q(`SELECT pg_terminate_backend(a.pid) ok FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid
    WHERE l.locktype='advisory' AND l.granted AND a.application_name=$1`, [w.name]);
  if (r.length !== 1) throw new Error(`expected one lock session for ${w.name}, found ${r.length}`);
  mark(`terminated ${w.name}'s lock session`);
}

function cli(...args) {
  return new Promise((resolve) => execFile('node', ['dist/live/cli.js', ...args], { env: { ...process.env, DATABASE_URL: URL_ }, timeout: 20000 }, (err, stdout, stderr) => {
    const out = (stdout + stderr).replace(/^migrated.*\n/gm, '').trim();
    const res = { code: err ? (err.code ?? err.signal) : 0, out };
    mark(`CLI ${args[0]} exit ${res.code}`, { out: out.split('\n').slice(-1)[0].slice(0, 200) });
    resolve(res);
  }));
}
const resolveArgs = (cid, evidence) => ['resolve-no-order', '--name', NAME, '--order', cid, '--confirm', `WORKER STOPPED AND ORDER NOT ACCEPTED ${cid}`, '--evidence', evidence];

async function reset(label) {
  for (const w of workers) await w.stop();
  workers = [];
  await q('TRUNCATE live_fills,live_orders,live_cash_flows,live_ledger,live_equity,live_cycles,live_accounts,system_events RESTART IDENTITY CASCADE');
  await createLiveAccount(admin, { name: NAME, environment: 'testnet', strategyId: 'trend_sma100d@1', limits: { maxExposure: CAP } });
  await activateLiveAccount(admin, NAME, ACTIVATION_PHRASE(NAME, 'testnet'), 'synthetic regression account');
  const sim = new SimExchange();
  S = { label, sim, clock: end + 10 * MIN, t0: performance.now(), timeline: [], submissions: [], events: [], checks: [], accountView: null, peak: 0 };
  S.clock0 = S.clock;
  sim.now = () => S.clock;
  sim.setBook('BTCUSDT', PX); sim.setBook('BTCUSDC', PX); sim.setBook('USDCUSDT', 1);
}
const later = (ms) => (S.clock += ms);

async function evidence(db = admin) {
  const bal = Object.fromEntries([...S.sim.balances].map(([k, b]) => [k, +(b.free + b.locked).toFixed(8)]));
  return {
    simulatorSubmissions: S.submissions.map((s) => `${s.cid} ${s.side} ${s.qty} ${s.symbol} @${s.at} by ${s.worker}: ${s.result ?? 'no response'}`),
    acceptedOrders: S.sim.orders.map((o) => `${o.clientOrderId} ${o.side} ${o.status} executed ${o.executedQty}`),
    economicPurchases: S.sim.orders.filter((o) => o.side === 'BUY' && o.executedQty > 0).length,
    exchangeFees: S.sim.orders.flatMap((o) => o.trades.map((t) => `${o.clientOrderId} trade ${t.id}: ${t.commission} ${t.commissionAsset}`)),
    bookedFills: (await q('SELECT o.client_order_id cid, f.trade_id, f.qty, f.commission, f.commission_asset, f.commission_usdt FROM live_fills f JOIN live_orders o ON o.id=f.order_id ORDER BY f.id', [], db))
      .map((f) => `${f.cid} trade ${f.trade_id}: qty ${f.qty}, fee ${f.commission} ${f.commission_asset} (${Number(f.commission_usdt).toFixed(5)} USDT)`),
    externalCashFlows: (await q('SELECT asset,amount FROM live_cash_flows ORDER BY id', [], db)).map((f) => `${+Number(f.amount).toFixed(8)} ${f.asset}`),
    orders: (await q('SELECT client_order_id cid,status,dispatch_pending FROM live_orders ORDER BY id', [], db)).map((o) => `${o.cid}:${o.status}${o.dispatch_pending ? ' (dispatch pending)' : ''}`),
    exchangeBalances: bal,
    ledger: Object.fromEntries((await q('SELECT asset,qty FROM live_ledger ORDER BY asset', [], db)).map((r) => [r.asset, +Number(r.qty).toFixed(8)])),
    peakBtcShare: +S.peak.toFixed(4),
    lastCycle: (await q('SELECT status,waiting_for FROM live_cycles WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1', [], db))[0],
  };
}
function booksMatch(e) {
  const assets = new Set([...Object.keys(e.exchangeBalances), ...Object.keys(e.ledger)]);
  for (const a of assets) if (Math.abs((e.ledger[a] ?? 0) - (e.exchangeBalances[a] ?? 0)) > 1e-8) return false;
  return true;
}
async function lastCycle() { return (await q('SELECT status,waiting_for FROM live_cycles WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1'))[0] ?? {}; }
const flowsNow = async () => (await q('SELECT asset,amount FROM live_cash_flows ORDER BY id')).map((f) => `${+Number(f.amount).toFixed(8)} ${f.asset}`);
async function finish(extra = {}) {
  const e = await evidence();
  const r = { case: S.label, checks: S.checks, ...extra, evidence: e, timeline: S.timeline };
  results.push(r);
  console.log(JSON.stringify(r, null, 1));
}

// ------------------------------------------------------------------------------------------------ cases
const cases = {
  // B1: buy and fee booked, then the exchange keeps returning the pre-trade snapshot (with its own old updateTime),
  // across a worker restart; a genuine deposit lands while balances catch up.
  async staleAfterFill() {
    await reset('B1 stale pre-trade snapshot after a booked fill (account updateTime reported)');
    let a = await worker('s-a');
    await a.run(); later(MIN);
    S.sim.deposit('USDT', 100);
    const preTrade = structuredClone(await S.sim.account());
    later(MIN); await a.run();
    const postTrade = structuredClone(await S.sim.account());
    const afterFill = await evidence();
    check('first cycle: one buy and one booked fill', afterFill.economicPurchases === 1 && afterFill.bookedFills.length === 1, afterFill);
    S.accountView = () => preTrade; // stale, repeated
    for (let k = 0; k < 3; k++) { later(MIN); await a.run(); }
    await a.stop(); mark('worker s-a killed; restarting as s-b');
    const b = await worker('s-b');
    for (let k = 0; k < 2; k++) { later(MIN); await b.run(); }
    const stale = await evidence();
    check('stale snapshots: no deposit/withdrawal recorded', JSON.stringify(stale.externalCashFlows) === JSON.stringify(['100 USDT']), stale.externalCashFlows);
    check('stale snapshots: ledger not overwritten', JSON.stringify(stale.ledger) === JSON.stringify(afterFill.ledger), { before: afterFill.ledger, after: stale.ledger });
    check('stale snapshots: no further order', stale.simulatorSubmissions.length === 1, stale.simulatorSubmissions);
    check('stale snapshots: cycle waits and says why', stale.lastCycle?.status === 'WAITING' && /snapshot|stale|predates/i.test(stale.lastCycle?.waiting_for ?? ''), stale.lastCycle);
    const staleReason = stale.lastCycle;
    // a genuine deposit arrives while the endpoint still lags
    later(MIN); S.sim.deposit('USDT', 50);
    later(MIN); await b.run();
    const lagWithDeposit = { flows: await flowsNow(), cycle: await lastCycle(), submissions: S.submissions.length };
    check('deposit while lagging: nothing recorded or sent yet', JSON.stringify(lagWithDeposit.flows) === JSON.stringify(['100 USDT']) && lagWithDeposit.submissions === 1, lagWithDeposit);
    // partly caught up: reflects the fill but not yet the deposit
    S.accountView = () => postTrade;
    later(MIN); await b.run();
    const partly = { flows: await flowsNow(), cycle: await lastCycle(), submissions: S.submissions.length };
    check('partly caught up (fill only): no flow, no order', JSON.stringify(partly.flows) === JSON.stringify(['100 USDT']) && partly.submissions === 1, partly);
    S.accountView = null;
    for (let k = 0; k < 3; k++) { later(MIN); await b.run(); }
    const e = await evidence();
    check('genuine deposit recognised exactly once', JSON.stringify(e.externalCashFlows) === JSON.stringify(['100 USDT', '50 USDT']), e.externalCashFlows);
    check('ledger equals exchange balances', booksMatch(e), { ledger: e.ledger, exchange: e.exchangeBalances });
    check('peak BTC share within the 40 % cap', e.peakBtcShare <= CAP + 0.01, e.peakBtcShare);
    await finish({ staleWaitingReason: staleReason, lagWithDeposit, partly });
  },

  // B1 without updateTime: a pre-trade snapshot is still recognised by its balance signature; a genuine withdrawal
  // while fills are unconfirmed is ambiguous: the bot must wait, say why and send nothing until evidence arrives.
  async staleNoUpdateTime() {
    await reset('B1b no updateTime reported: stale snapshot, then an ambiguous genuine withdrawal');
    const strip = (x) => { const { updateTime, ...rest } = x; return rest; };
    const a = await worker('n-a');
    S.accountView = (x) => strip(x);
    await a.run(); later(MIN);
    S.sim.deposit('USDT', 100);
    const preTrade = strip(structuredClone(await S.sim.account()));
    later(MIN); await a.run();
    S.accountView = () => preTrade;
    for (let k = 0; k < 2; k++) { later(MIN); await a.run(); }
    const stale = await evidence();
    check('stale (no updateTime): no deposit/withdrawal recorded', JSON.stringify(stale.externalCashFlows) === JSON.stringify(['100 USDT']), stale.externalCashFlows);
    check('stale (no updateTime): no further order', stale.simulatorSubmissions.length === 1, stale.simulatorSubmissions);
    check('stale (no updateTime): waits and says why', stale.lastCycle?.status === 'WAITING' && /stale|ambiguous/i.test(stale.lastCycle?.waiting_for ?? ''), stale.lastCycle);
    // genuine withdrawal of 5 USDT; snapshots now current but still without updateTime
    S.sim.balances.get('USDT').free -= 5; S.sim.lastBalanceUpdate = S.clock;
    S.accountView = (x) => strip(x);
    for (let k = 0; k < 2; k++) { later(MIN); await a.run(); }
    const ambiguous = await evidence();
    check('ambiguous: withdrawal not recorded yet, no order', JSON.stringify(ambiguous.externalCashFlows) === JSON.stringify(['100 USDT']) && ambiguous.simulatorSubmissions.length === 1, ambiguous);
    check('ambiguous: waits and says why', ambiguous.lastCycle?.status === 'WAITING' && /ambiguous|updateTime|cannot be told/i.test(ambiguous.lastCycle?.waiting_for ?? ''), ambiguous.lastCycle);
    // the exchange reports updateTime again: the withdrawal is recognised once, and a later deposit too
    S.accountView = null;
    later(MIN); await a.run();
    later(MIN); S.sim.deposit('USDT', 50);
    for (let k = 0; k < 3; k++) { later(MIN); await a.run(); }
    const e = await evidence();
    check('withdrawal and later deposit each recognised exactly once', JSON.stringify(e.externalCashFlows) === JSON.stringify(['100 USDT', '-5 USDT', '50 USDT']), e.externalCashFlows);
    check('ledger equals exchange balances', booksMatch(e), { ledger: e.ledger, exchange: e.exchangeBalances });
    check('peak BTC share within the cap', e.peakBtcShare <= CAP + 0.01, e.peakBtcShare);
    await finish({ staleWaitingReason: stale.lastCycle, ambiguousWaitingReason: ambiguous.lastCycle });
  },

  // B1c: the snapshot carries a current updateTime but lagging balances (inconsistent read). Repeated; then a genuine
  // deposit once balances are current. (A lagging snapshot that already contains a new deposit is not covered.)
  async staleCurrentUpdateTime() {
    await reset('B1c snapshot with a current updateTime but pre-trade balances');
    const a = await worker('c-a');
    await a.run(); later(MIN);
    S.sim.deposit('USDT', 100);
    const preBalances = structuredClone((await S.sim.account()).balances);
    later(MIN); await a.run();
    S.accountView = (x) => ({ ...x, updateTime: S.clock, balances: preBalances });
    for (let k = 0; k < 3; k++) { later(MIN); await a.run(); }
    const stale = await evidence();
    later(MIN); S.sim.deposit('USDT', 50);
    check('no deposit/withdrawal from the lagging balances', JSON.stringify(stale.externalCashFlows) === JSON.stringify(['100 USDT']), stale.externalCashFlows);
    check('no further order', stale.simulatorSubmissions.length === 1, stale.simulatorSubmissions);
    check('waits and says why', stale.lastCycle?.status === 'WAITING' && /stale/i.test(stale.lastCycle?.waiting_for ?? ''), stale.lastCycle);
    S.accountView = null;
    for (let k = 0; k < 3; k++) { later(MIN); await a.run(); }
    const e = await evidence();
    check('genuine deposit recognised exactly once', JSON.stringify(e.externalCashFlows) === JSON.stringify(['100 USDT', '50 USDT']), e.externalCashFlows);
    check('ledger equals exchange balances', booksMatch(e), { ledger: e.ledger, exchange: e.exchangeBalances });
    check('peak BTC share within the cap', e.peakBtcShare <= CAP + 0.01, e.peakBtcShare);
    await finish({ staleWaitingReason: stale.lastCycle });
  },

  // B2a: the original worker holds a committed dispatch grant, is partitioned and has not noticed. Recovery must not
  // authorise a conflicting order; the old worker's late request must not produce a second purchase.
  async oldWorkerCanDispatch() {
    await reset('B2a resolve-no-order while the original worker can still dispatch');
    const a = await worker('o-a'), b = await worker('o-b');
    await a.run(); later(MIN);
    S.sim.deposit('USDT', 100);
    const h = a.hold('granted');
    const ra = a.run(['granted']);
    await h.arrived.promise;
    const cid = (await q('SELECT client_order_id FROM live_orders ORDER BY id DESC LIMIT 1'))[0].client_order_id;
    a.proxy.partition(); mark('o-a partitioned (alive, has not observed)');
    await terminateLock(a);
    const pause1 = await cli('pause', '--name', NAME, '--reason', 'operator');
    later(MIN); await b.run();
    later(MIN); await b.run();
    const resolve = await cli(...resolveArgs(cid, 'no order visible after 2 lookups'));
    const afterResolve = (await q('SELECT status, dispatch_pending FROM live_orders WHERE client_order_id=$1', [cid]))[0];
    check('resolve-no-order does not finalize the order', !['NOT_ACCEPTED', 'NOT_SENT'].includes(afterResolve.status), afterResolve);
    const resume1 = await cli('resume', '--name', NAME);
    later(MIN); await b.run();
    const blocked = { submissions: S.submissions.length, cycle: await lastCycle() };
    check('no conflicting order while the old worker can dispatch', blocked.submissions === 0, blocked);
    h.release.resolve(); mark('o-a released (still partitioned)');
    await sleep(800); a.proxy.heal(); mark('o-a partition healed');
    await ra.catch(() => {});
    await sleep(1500);
    for (let k = 0; k < 2; k++) { later(MIN); await b.run(); }
    const pause2 = await cli('pause', '--name', NAME, '--reason', 'operator');
    const resume2 = await cli('resume', '--name', NAME);
    for (let k = 0; k < 3; k++) { later(MIN); await b.run(); }
    const e = await evidence();
    check('exactly one economic purchase', e.economicPurchases === 1, e.acceptedOrders);
    check('no false deposit/withdrawal', JSON.stringify(e.externalCashFlows) === JSON.stringify(['100 USDT']), e.externalCashFlows);
    check('ledger equals exchange balances', booksMatch(e), { ledger: e.ledger, exchange: e.exchangeBalances });
    check('peak BTC share within the cap', e.peakBtcShare <= CAP + 0.01, e.peakBtcShare);
    await finish({ cli: { pauseWhileGrantOpen: pause1.out, resolveNoOrder: resolve.out, resumeAttempt: `${resume1.code}: ${resume1.out}`, pauseAfterOldWorkerReported: pause2.out, resume: resume2.out } });
  },

  // B2b: request accepted, ack lost, order and the balance change invisible for 30 min. Worker truly stopped.
  async acceptedInvisible() {
    await reset('B2b resolve-no-order while an accepted order is temporarily invisible');
    const a = await worker('i-a');
    await a.run(); later(MIN);
    S.sim.deposit('USDT', 100);
    const preTrade = structuredClone(await S.sim.account());
    S.sim.loseNextAck = true; S.sim.visibilityDelayMs = 30 * MIN;
    await a.run();
    S.accountView = () => preTrade; // the account endpoint lags like the order lookup
    for (let k = 0; k < 12; k++) { later(MIN); await a.run(); }
    const cid = (await q('SELECT client_order_id FROM live_orders'))[0].client_order_id;
    await a.stop(); mark('i-a stopped');
    const pause = await cli('pause', '--name', NAME, '--reason', 'operator');
    const resolve = await cli(...resolveArgs(cid, 'request timed out; 12 negative lookups over 12 min'));
    const afterResolve = (await q('SELECT status FROM live_orders WHERE client_order_id=$1', [cid]))[0];
    check('resolve-no-order does not finalize the order', !['NOT_ACCEPTED', 'NOT_SENT'].includes(afterResolve.status), afterResolve);
    const resume = await cli('resume', '--name', NAME);
    const b = await worker('i-b');
    later(MIN); await b.run();
    const waiting = { submissions: S.submissions.length, cycle: await lastCycle() };
    check('no conflicting order while acceptance is possible', waiting.submissions === 1, waiting);
    S.accountView = null;
    later(20 * MIN); await b.run();
    for (let k = 0; k < 2; k++) { later(MIN); await b.run(); }
    const e = await evidence();
    const t = S.sim.orders[0].trades[0];
    const fill = (await q('SELECT commission, commission_asset FROM live_fills'))[0];
    check('exactly one economic purchase', e.economicPurchases === 1, e.acceptedOrders);
    check('late fill booked exactly once under the original client id', e.bookedFills.length === 1 && e.bookedFills[0].startsWith(cid), e.bookedFills);
    check('fee equals the exchange fee', fill && Math.abs(fill.commission - t.commission) < 1e-12 && fill.commission_asset === t.commissionAsset, { fill, exchange: [t.commission, t.commissionAsset] });
    check('no false deposit/withdrawal', JSON.stringify(e.externalCashFlows) === JSON.stringify(['100 USDT']), e.externalCashFlows);
    check('ledger equals exchange balances', booksMatch(e), { ledger: e.ledger, exchange: e.exchangeBalances });
    check('peak BTC share within the cap', e.peakBtcShare <= CAP + 0.01, e.peakBtcShare);
    await finish({ cli: { pause: pause.out, resolveNoOrder: resolve.out, resume: resume.out }, waitingWhileInvisible: waiting.cycle });
  },

  // B2c: a request that provably never left (connection refused) is recovered by the normal scheduler.
  async provenNeverSent() {
    await reset('B2c request proven never sent (connection refused)');
    const a = await worker('p-a');
    await a.run(); later(MIN);
    S.sim.deposit('USDT', 100);
    S.sim.refuseNextConnection = true;
    await a.run();
    const cid = (await q('SELECT client_order_id FROM live_orders ORDER BY id LIMIT 1'))[0].client_order_id;
    const explain = await cli(...resolveArgs(cid, 'connection refused'));
    for (let k = 0; k < 3; k++) { later(MIN); await a.run(); }
    const e = await evidence();
    const row = (await q('SELECT status, client_order_id FROM live_orders WHERE client_order_id=$1', [cid]))[0];
    check('original order recovered as never sent (same client id)', row.status === 'NOT_SENT', row);
    check('exactly one economic purchase after recovery', e.economicPurchases === 1, e.acceptedOrders);
    check('no false deposit/withdrawal', JSON.stringify(e.externalCashFlows) === JSON.stringify(['100 USDT']), e.externalCashFlows);
    check('ledger equals exchange balances', booksMatch(e), { ledger: e.ledger, exchange: e.exchangeBalances });
    await finish({ cli: { resolveNoOrder: explain.out } });
  },

  // B2d: a request lost after it left (timeout). Nonacceptance cannot be shown; the operator sees why and what is needed.
  async timeoutLost() {
    await reset('B2d request lost after sending (timeout): no safe automatic recovery');
    const a = await worker('t-a');
    await a.run(); later(MIN);
    S.sim.deposit('USDT', 100);
    S.sim.dropNextRequest = true;
    await a.run();
    for (let k = 0; k < 30; k++) { later(MIN); await a.run(); }
    const cid = (await q('SELECT client_order_id FROM live_orders'))[0].client_order_id;
    await a.stop();
    await cli('pause', '--name', NAME, '--reason', 'operator');
    const resolve = await cli(...resolveArgs(cid, 'request timed out; 30 negative lookups; worker stopped'));
    const status = await cli('status');
    const row = (await q('SELECT status FROM live_orders WHERE client_order_id=$1', [cid]))[0];
    check('operator text and negative lookups do not resolve the order', row.status === 'UNKNOWN', row);
    const e = await evidence();
    check('no second submission', e.simulatorSubmissions.length === 1, e.simulatorSubmissions);
    check('waiting reason names the order and the missing evidence', /evidence|cannot be excluded/i.test(e.lastCycle?.waiting_for ?? ''), e.lastCycle);
    await finish({ cli: { resolveNoOrder: resolve.out, status: status.out } });
  },

  // B2e: the original worker noticed its lost session after the grant and did not send. It records that fact,
  // and the scheduler clears the grant without operator text.
  async observedNoSend() {
    await reset('B2e original worker observed the disconnect and did not send');
    const a = await worker('x-a'), b = await worker('x-b');
    await a.run(); later(MIN);
    S.sim.deposit('USDT', 100);
    const h = a.hold('granted');
    const ra = a.run(['granted']);
    await h.arrived.promise;
    await terminateLock(a);
    await sleep(300);
    const pause1 = await cli('pause', '--name', NAME, '--reason', 'operator');
    h.release.resolve();
    await ra.catch(() => {});
    await sleep(500);
    later(MIN); await b.run();
    const pause2 = await cli('pause', '--name', NAME, '--reason', 'operator');
    check('Pause confirmed without operator resolution once the worker reported no send', / paused$/.test(pause2.out), pause2.out);
    await cli('resume', '--name', NAME);
    for (let k = 0; k < 2; k++) { later(MIN); await b.run(); }
    const e = await evidence();
    check('exactly one economic purchase', e.economicPurchases === 1, e.acceptedOrders);
    check('ledger equals exchange balances', booksMatch(e), { ledger: e.ledger, exchange: e.exchangeBalances });
    await finish({ cli: { pauseWhileGrantOpen: pause1.out, pauseAfter: pause2.out } });
  },

  // B2f: an order resolved by operator attestation under 5ab7ae68 (NOT_ACCEPTED) actually executed and appears late.
  // After upgrading, it must still be checked; its fill and fee are booked once, never as a deposit/withdrawal.
  async legacyResolvedLateFill() {
    S = { label: 'B2f order resolved by attestation before the upgrade, then appears with a fill', clock: end + 10 * MIN, t0: performance.now(), timeline: [], submissions: [], events: [], checks: [], peak: 0 };
    S.clock0 = S.clock;
    const pool = new Pool({ connectionString: UPGRADE_URL });
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await pool.query('CREATE TABLE schema_migrations (name text PRIMARY KEY)');
    const dir = join(__dirname, '../src/db/migrations');
    for (const f of readdirSync(dir).sort().filter((f) => f < '011')) {
      await pool.query(readFileSync(join(dir, f), 'utf8'));
      await pool.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
    }
    for (let i = 0; i < bars.length; i += 400) await upsertCandles(pool, 'binance', 'BTCUSDT', bars.slice(i, i + 400));
    const sim = new SimExchange();
    S.sim = sim; sim.now = () => S.clock;
    sim.setBook('BTCUSDT', PX); sim.setBook('USDCUSDT', 1);
    sim.deposit('USDT', 100);
    // The order executed on the exchange but stays invisible for a while.
    sim.visibilityDelayMs = 20 * MIN;
    sim.loseNextAck = true;
    await sim.newOrder({ symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', timeInForce: 'IOC', quantity: '0.00093', price: '42600', newClientOrderId: 'bt1x2l0' }).catch(() => {});
    S.peak = btcShare();
    await pool.query(`
      INSERT INTO live_accounts(name, environment, strategy_id, state, activated_at, limits) VALUES ('${NAME}','testnet','trend_sma100d@1','active', now(), '{"maxExposure":0.4}');
      INSERT INTO live_cycles(account_id, trigger, started_at, finished_at, status) VALUES (1,'schedule',now(),now(),'DONE');
      INSERT INTO live_orders(account_id,cycle_id,client_order_id,purpose,symbol,side,type,time_in_force,price,quantity,status,submitted_at,resolved_at,last_error)
        VALUES (1,1,'bt1x2l0','rebalance','BTCUSDT','BUY','LIMIT','IOC',42600,0.00093,'NOT_ACCEPTED',now(),now(),'Operator attested worker stopped and order not accepted. Evidence: timeout');
      INSERT INTO live_ledger(account_id,asset,qty) VALUES (1,'USDT',100),(1,'BTC',0);
      INSERT INTO live_cash_flows(account_id,asset,amount,value_usdt,source) VALUES (1,'USDT',100,100,'initial');
    `);
    await migrate(pool);
    const realNow = Date.now;
    Date.now = () => S.clock;
    const live = new LiveService({ pool, event: async () => {} });
    live.exchangeFor = () => new Proxy(sim, { get: (t, k) => (k === 'newOrder' ? async (...x) => { const r = { worker: 'scheduler', cid: x[0].newClientOrderId, side: x[0].side, symbol: x[0].symbol, qty: x[0].quantity, at: `+${Math.round((S.clock - S.clock0) / 1000)}s` }; S.submissions.push(r); try { const v = await t.newOrder(...x); r.result = `${v.status} ${v.executedQty}`; return v; } finally { S.peak = Math.max(S.peak, btcShare()); } } : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) });
    try {
      later(MIN); await live.tick();
      const hidden = { flows: (await q('SELECT asset,amount FROM live_cash_flows ORDER BY id', [], pool)).map((f) => `${+Number(f.amount).toFixed(8)} ${f.asset}`), cycle: (await q('SELECT status,waiting_for FROM live_cycles ORDER BY id DESC LIMIT 1', [], pool))[0], submissions: S.submissions.length };
      check('while invisible: no false deposit/withdrawal and no order', JSON.stringify(hidden.flows) === JSON.stringify(['100 USDT']) && hidden.submissions === 0, hidden);
      later(20 * MIN); await live.tick();
      later(MIN); await live.tick();
      const e = await evidence(pool);
      const t = sim.orders[0].trades[0];
      const fill = (await q('SELECT commission, commission_asset FROM live_fills', [], pool))[0];
      check('late fill booked exactly once under the original client id', e.bookedFills.length === 1 && e.bookedFills[0].startsWith('bt1x2l0'), e.bookedFills);
      check('fee equals the exchange fee', fill && Math.abs(fill.commission - t.commission) < 1e-12, { fill, exchange: [t.commission, t.commissionAsset] });
      check('no false deposit/withdrawal', JSON.stringify(e.externalCashFlows) === JSON.stringify(['100 USDT']), e.externalCashFlows);
      check('ledger equals exchange balances', booksMatch(e), { ledger: e.ledger, exchange: e.exchangeBalances });
      check('no second purchase', e.economicPurchases === 1, e.acceptedOrders);
      const r = { case: S.label, checks: S.checks, whileInvisible: hidden, evidence: e };
      results.push(r);
      console.log(JSON.stringify(r, null, 1));
    } finally {
      Date.now = realNow;
      await pool.end();
    }
  },
};

async function main() {
  const which = process.argv.slice(2);
  const guard = setTimeout(() => { console.error('timeout'); for (const w of workers) w.proc.kill('SIGKILL'); process.exit(2); }, 300000);
  guard.unref();
  await migrate(admin);
  for (let i = 0; i < bars.length; i += 400) await upsertCandles(admin, 'binance', 'BTCUSDT', bars.slice(i, i + 400));
  for (const name of which.length ? which : Object.keys(cases)) {
    try { await cases[name](); } catch (e) { results.push({ case: name, checks: [{ name: 'case ran to completion', ok: false, detail: String(e.stack ?? e) }] }); console.log(JSON.stringify(results.at(-1))); }
  }
  console.log('\n==== SUMMARY');
  let failed = 0;
  for (const r of results) for (const c of r.checks) { if (!c.ok) failed++; console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${r.case} :: ${c.name}`); }
  console.log(`${failed} failed check(s)`);
  process.exitCode = failed ? 1 : 0;
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(async () => { for (const w of workers) await w.stop(); await admin.end(); });
