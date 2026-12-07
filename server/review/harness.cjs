// Independent review harness for fix/live-exec-recovery (5ab7ae68). Disposable PostgreSQL only.
// Workers are separate OS processes (review/worker.cjs) running LiveService.tick(); operator actions use the real
// CLI (dist/live/cli.js) as separate processes. The exchange is a local SimExchange in this process.
// Each worker's DB traffic goes through a TCP proxy here so a scenario can partition it (the worker then does not
// observe a backend termination until the partition heals).
require('reflect-metadata');
const assert = require('node:assert/strict');
const net = require('node:net');
const { fork, execFile } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { Pool } = require('pg');
const { migrate } = require('../dist/db/migrate');
const { upsertCandles } = require('../dist/db/candles');
const { SimExchange } = require('../dist/live/sim-exchange');
const { createLiveAccount, activateLiveAccount, ACTIVATION_PHRASE } = require('../dist/live/accounts');

const URL_ = process.env.DATABASE_URL;
assert.match(new URL(URL_).pathname, /review_test$/, 'refusing to run outside review_test');
const PG = new URL(URL_);
const admin = new Pool({ connectionString: URL_, application_name: 'review-admin' });
const H = 3600000, MIN = 60000;
const end = Date.UTC(2026, 5, 1);
const bars = Array.from({ length: 2500 }, (_, i) => { const c = 40000 + i; return { openTime: end - (2500 - i) * H, open: c, high: c, low: c, close: c, volume: 1 }; });
const NAME = 'rev';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const q = async (sql, p) => (await admin.query(sql, p)).rows;

let S; // scenario state
let workers = [];
const out = [];
const T = () => Math.round(performance.now() - S.t0);
const mark = (what, extra = {}) => { const e = { t_ms: T(), clock: new Date(S.clock).toISOString().slice(11, 19), what, ...extra }; S.timeline.push(e); };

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

async function worker(name) {
  const proxy = dbProxy();
  const port = await proxy.listen();
  const url = new URL(URL_); url.hostname = '127.0.0.1'; url.port = String(port);
  const proc = fork(require.resolve('./worker.cjs'), [name], { env: { ...process.env, DATABASE_URL: url.toString() }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const w = { name, pid: proc.pid, proc, proxy, wait: null, hook: {}, observed: [] };
  workers.push(w);
  proc.on('message', async (m) => {
    if (m.log) { if (/OBSERVED/.test(m.log)) { w.observed.push(T()); mark(m.log); } return; }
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
        const rec = { worker: name, cid: args[0].newClientOrderId, side: args[0].side, symbol: args[0].symbol, t_ms: T(), clock: S.clock };
        S.submissions.push(rec);
        mark(`SIMULATOR RECEIVED newOrder ${rec.cid} ${rec.side} ${rec.symbol} from ${name}`);
        try { value = await S.sim.newOrder(...args); rec.result = value.status; } catch (e) { rec.result = e.constructor.name; throw e; }
      } else if (method === 'queryOrder') {
        value = await S.sim.queryOrder(...args);
        S.lookups.push({ by: name, cid: args[1], found: !!value, clock: S.clock });
      } else if (method === 'myTrades' && S.tradesHidden) value = [];
      else if (method === 'account' && S.staleAccount) { S.staleReads++; value = { ...(await S.sim.account()), balances: S.staleAccount }; }
      else value = await S.sim[method](...args);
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

/** Kill the backend that holds this worker's cycle (advisory) lock. */
async function terminateLock(w) {
  const r = await q(`SELECT pg_terminate_backend(a.pid) ok FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid
    WHERE l.locktype='advisory' AND l.granted AND a.application_name=$1`, [w.name]);
  assert.equal(r.length, 1, `expected exactly one lock session for ${w.name}`);
  mark(`terminated ${w.name}'s lock session (server side)`);
}

function cli(...args) {
  const t = T();
  return new Promise((resolve) => execFile('node', ['dist/live/cli.js', ...args], { env: { ...process.env, DATABASE_URL: URL_ }, timeout: 20000 }, (err, stdout, stderr) => {
    const res = { args: args.filter((a) => !a.startsWith('WORKER STOPPED')).join(' ').slice(0, 80), code: err ? (err.code ?? err.signal) : 0, out: (stdout + stderr).replace(/^migrated.*\n/gm, '').trim(), start_ms: t, end_ms: T() };
    mark(`CLI ${args[0]} returned`, { code: res.code, out: res.out.split('\n').filter((l) => !/^\s*$/.test(l)).slice(-1)[0] });
    resolve(res);
  }));
}
const resolveArgs = (cid, evidence) => ['resolve-no-order', '--name', NAME, '--order', cid, '--confirm', `WORKER STOPPED AND ORDER NOT ACCEPTED ${cid}`, '--evidence', evidence];

async function reset(label) {
  for (const w of workers) await w.stop();
  workers = [];
  await q('TRUNCATE live_fills,live_orders,live_cash_flows,live_ledger,live_equity,live_cycles,live_accounts,system_events RESTART IDENTITY CASCADE');
  const id = await createLiveAccount(admin, { name: NAME, environment: 'testnet', strategyId: 'trend_sma100d@1', limits: { maxExposure: 0.4 } });
  await activateLiveAccount(admin, NAME, ACTIVATION_PHRASE(NAME, 'testnet'), 'synthetic review account');
  const sim = new SimExchange();
  S = { label, id, sim, clock: end + 10 * MIN, t0: performance.now(), timeline: [], submissions: [], lookups: [], events: [], tradesHidden: false, staleAccount: null, staleReads: 0 };
  sim.now = () => S.clock;
  sim.setBook('BTCUSDT', 42500); sim.setBook('BTCUSDC', 42500); sim.setBook('USDCUSDT', 1);
}
const later = (ms) => (S.clock += ms);

async function snap() {
  const bal = Object.fromEntries([...S.sim.balances].map(([k, b]) => [k, +(b.free + b.locked).toFixed(8)]));
  const px = 42500;
  const eq = (bal.BTC ?? 0) * px + (bal.USDT ?? 0) + (bal.USDC ?? 0);
  return {
    submissions: S.submissions.map((s) => `${s.cid}@${s.t_ms}ms:${s.result ?? 'in flight'}`),
    simAccepted: S.sim.orders.map((o) => ({ cid: o.clientOrderId, status: o.status, qty: o.executedQty, fees: o.trades.map((t) => `${t.commission} ${t.commissionAsset}`) })),
    economicPurchases: S.sim.orders.filter((o) => o.side === 'BUY' && o.executedQty > 0).length,
    exchangeBalances: bal, btcShare: eq ? +((bal.BTC ?? 0) * px / eq).toFixed(4) : null,
    orders: (await q('SELECT client_order_id cid,status,dispatch_pending,not_found_count nf,executed_qty FROM live_orders ORDER BY id')),
    ledger: Object.fromEntries((await q('SELECT asset,qty FROM live_ledger ORDER BY asset')).map((r) => [r.asset, +Number(r.qty).toFixed(8)])),
    flows: (await q('SELECT asset,amount,source FROM live_cash_flows ORDER BY id')).map((f) => `${f.amount} ${f.asset}`),
    fills: (await q('SELECT trade_id,qty,commission,commission_asset,commission_usdt FROM live_fills ORDER BY id')),
    lastCycle: (await q('SELECT status,waiting_for FROM live_cycles WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1'))[0],
    accountState: (await q('SELECT state FROM live_accounts WHERE name=$1', [NAME]))[0]?.state,
  };
}
function booksMatch(s) {
  for (const [a, v] of Object.entries(s.exchangeBalances)) if (Math.abs((s.ledger[a] ?? 0) - v) > 1e-8) return false;
  return true;
}
const record = (obj) => { out.push({ scenario: S.label, ...obj, timeline: S.timeline }); console.log(JSON.stringify({ scenario: S.label, ...obj, timeline: S.timeline }, null, 1)); };

// ---------------------------------------------------------------------------------------------- scenarios
const scenarios = {
  // 1. Accepted buy + fills hidden past the old 10 min / 3 lookup write-off; restart; stale balance offered while
  //    unknown, while RECONCILING, and once more right after the fills are booked.
  async hidden() {
    await reset('1a hidden accepted buy, restart, stale balance');
    let a = await worker('h-a');
    await a.run(); later(MIN);
    S.sim.deposit('USDT', 100);
    S.sim.loseNextAck = true; S.sim.visibilityDelayMs = 20 * MIN; S.tradesHidden = true;
    await a.run();
    for (let k = 0; k < 6; k++) { later(MIN); await a.run(); }
    await a.stop(); mark('worker h-a killed (restart)');
    const b = await worker('h-b');
    S.staleAccount = [{ asset: 'USDT', free: 100, locked: 0 }];
    for (let k = 0; k < 8; k++) { later(MIN); await b.run(); }
    const beyondOldTimeout = await snap();
    const staleReadsWhileUnknown = S.staleReads;
    later(8 * MIN); await b.run(); // now visible, trades still hidden
    const visibleTradesHidden = await snap();
    const staleReadsWhileReconciling = S.staleReads;
    S.tradesHidden = false;
    later(MIN); await b.run(); // fills appear; account endpoint still stale
    const afterFillsStaleAccount = await snap();
    S.staleAccount = null;
    later(MIN); await b.run();
    later(MIN); await b.run();
    const final = await snap();
    const t = S.sim.orders[0].trades[0];
    record({
      beyondOldTimeout: { minutesSinceSubmit: 14, lookups: S.lookups.filter((l) => !l.found).length, orders: beyondOldTimeout.orders, lastCycle: beyondOldTimeout.lastCycle, flows: beyondOldTimeout.flows, submissions: beyondOldTimeout.submissions, staleReadsWhileUnknown },
      visibleTradesHidden: { orders: visibleTradesHidden.orders, lastCycle: visibleTradesHidden.lastCycle, staleReadsWhileReconciling },
      afterFillsStaleAccount: { flows: afterFillsStaleAccount.flows, orders: afterFillsStaleAccount.orders, submissions: afterFillsStaleAccount.submissions, lastCycle: afterFillsStaleAccount.lastCycle },
      final: { ...final, booksMatch: booksMatch(final), simTrade: { qty: t.qty, price: t.price, commission: t.commission, asset: t.commissionAsset } },
    });
  },

  // 1b. Request genuinely lost before acceptance: must wait indefinitely, never resend; then correct operator recovery.
  async lost() {
    await reset('1b request lost before acceptance');
    const a = await worker('l-a');
    await a.run(); later(MIN);
    S.sim.deposit('USDT', 100);
    S.sim.dropNextRequest = true;
    await a.run();
    for (let k = 0; k < 60; k++) { later(MIN); await a.run(); }
    const hourLater = await snap();
    const cid = hourLater.orders[0].cid;
    const status1 = await cli('status');
    const p = await cli('pause', '--name', NAME, '--reason', 'review');
    await a.stop(); mark('worker l-a stopped');
    const r2 = await cli(...resolveArgs(cid, 'simulator dropped the request before acceptance (no order record); dispatch call returned; worker stopped'));
    const res = await cli('status');
    await cli('resume', '--name', NAME);
    const b = await worker('l-b');
    later(MIN); await b.run();
    later(MIN); await b.run();
    const final = await snap();
    record({ hourLater: { lastCycle: hourLater.lastCycle, orders: hourLater.orders, submissions: hourLater.submissions, flows: hourLater.flows, simAccepted: hourLater.simAccepted }, statusWhileWaiting: status1.out, pause: p.out, resolution: r2.out, statusAfter: res.out, final: { ...final, booksMatch: booksMatch(final) } });
  },

  // 2. Lock session terminated after the ledger read; another worker books deposit + trade; then the first resumes.
  async fence() {
    for (const observe of [true, false]) {
      await reset(`2 ledger-read fence, first worker ${observe ? 'observes' : 'does NOT observe (partition)'} the disconnect`);
      const a = await worker('f-a'), b = await worker('f-b');
      await a.run(); later(MIN);
      S.sim.deposit('USDT', 100);
      const h = a.hold('ledger');
      const ra = a.run(['ledger']);
      await h.arrived.promise;
      if (!observe) { a.proxy.partition(); mark('f-a partitioned'); }
      await terminateLock(a);
      await sleep(300);
      later(1000);
      await b.run(); mark('f-b cycle done');
      const takeover = await snap();
      h.release.resolve(); mark('f-a released');
      if (!observe) { await sleep(1500); mark('f-a still blocked on its dead session; healing'); a.proxy.heal(); }
      await ra; mark('f-a tick returned');
      const afterA = await snap();
      later(MIN); await b.run();
      // equal genuine deposits, both workers racing each time
      for (let k = 0; k < 2; k++) { later(MIN); S.sim.deposit('USDT', 100); await Promise.all([a.run(), b.run()]); later(MIN); await b.run(); }
      const final = await snap();
      const aErr = S.events.filter((e) => /cycle failed/.test(e[2] ?? '')).map((e) => e[2]);
      record({ takeover: { flows: takeover.flows, submissions: takeover.submissions, fills: takeover.fills.length }, afterObsoleteWorker: { flows: afterA.flows, submissions: afterA.submissions, orders: afterA.orders.length, booksMatch: booksMatch(afterA), cycleErrors: aErr }, finalAfterTwoEqualDeposits: { flows: final.flows, submissions: final.submissions.length, economicPurchases: final.economicPurchases, btcShare: final.btcShare, booksMatch: booksMatch(final) } });
    }
  },

  // 3. Disconnect between durable dispatch grant and the exchange call; rebalance (USDT) and conversion (USDC).
  async grant() {
    for (const asset of ['USDT', 'USDC']) for (const observe of [true, false]) {
      await reset(`3 grant→disconnect, ${asset === 'USDT' ? 'rebalance' : 'conversion'}, worker ${observe ? 'observes' : 'does NOT observe'} the disconnect`);
      const a = await worker('g-a'), b = await worker('g-b');
      await a.run(); later(MIN);
      S.sim.deposit(asset, asset === 'USDT' ? 100 : 50);
      const h = a.hold('granted');
      const ra = a.run(['granted']);
      await h.arrived.promise;
      const grantRow = (await q('SELECT client_order_id, symbol, purpose, status, dispatch_pending FROM live_orders ORDER BY id DESC LIMIT 1'))[0];
      if (!observe) { a.proxy.partition(); mark('g-a partitioned'); }
      await terminateLock(a);
      await sleep(300);
      const pause1 = await cli('pause', '--name', NAME, '--reason', 'review');
      const status1 = await cli('status');
      later(MIN); await b.run(); mark('g-b cycle done (takeover)');
      const takeover = await snap();
      h.release.resolve(); mark('g-a released after Pause');
      await sleep(observe ? 300 : 800);
      if (!observe) { a.proxy.heal(); mark('g-a partition healed'); }
      await ra.catch(() => {}); mark('g-a tick returned');
      later(MIN); await b.run(); mark('g-b cycle done');
      const pause2 = await cli('pause', '--name', NAME, '--reason', 'review again');
      let resolution = null;
      if (pause2.out.includes('pending')) {
        await a.stop(); mark('g-a process stopped by operator');
        resolution = await cli(...resolveArgs(grantRow.client_order_id, 'g-a exited; simulator log shows no submission for this id'));
        await cli('pause', '--name', NAME, '--reason', 'after resolution');
      }
      const confirmedAt = S.timeline.filter((e) => /CLI pause returned/.test(e.what) && / paused$/.test(e.out ?? '')).map((e) => e.t_ms)[0];
      for (let k = 0; k < 3; k++) { later(MIN); await b.run(); }
      const final = await snap();
      record({ grantRow, pausePending: pause1.out, pauseLater: pause2.out, statusDuringPending: status1.out, takeover: { lastCycle: takeover.lastCycle, submissions: takeover.submissions }, resolution: resolution?.out ?? null, confirmedPausedAt_ms: confirmedAt, submissionsAfterConfirmedPause: S.submissions.filter((s) => confirmedAt !== undefined && s.t_ms > confirmedAt).length, final: { submissions: final.submissions, simAccepted: final.simAccepted, flows: final.flows, fills: final.fills.length, orders: final.orders, booksMatch: booksMatch(final), lastCycle: final.lastCycle } });
    }
  },

  // 4. Operator recovery command resolve-no-order.
  async resolve() {
    // 4a: refusals the software enforces
    await reset('4a resolve-no-order refusals');
    {
      const a = await worker('r-a');
      await a.run(); later(MIN);
      S.sim.deposit('USDT', 100);
      S.sim.dropNextRequest = true;
      await a.run();
      const cid = (await q('SELECT client_order_id FROM live_orders'))[0].client_order_id;
      const active = await cli(...resolveArgs(cid, 'e'));
      const noEvidence = await cli('resolve-no-order', '--name', NAME, '--order', cid, '--confirm', `WORKER STOPPED AND ORDER NOT ACCEPTED ${cid}`);
      await cli('pause', '--name', NAME, '--reason', 'r');
      const h = a.hold('ledger'); // ledger is not read while unknown; hold the lock with a long-running cycle instead
      const hold = a.hold('granted');
      // keep a cycle running with its lock: block the order lookup
      let release; const blockQuery = new Promise((r) => (release = r));
      const orig = S.sim.queryOrder.bind(S.sim);
      S.sim.queryOrder = async (...x) => { await blockQuery; return orig(...x); };
      later(MIN); const ra = a.run(); await sleep(500);
      const duringCycle = await cli(...resolveArgs(cid, 'e'));
      release(); await ra; S.sim.queryOrder = orig; void h; void hold;
      const filledLike = await cli(...resolveArgs('bt-nonexistent', 'e'));
      record({ refusals: { whileActive: active.out, missingEvidence: noEvidence.out, whileCycleHoldsLock: duringCycle.out, unknownOrder: filledLike.out } });
    }

    // 4b: old worker can still dispatch (grant committed, partitioned, has not observed). Operator resolves anyway.
    await reset('4b resolve while the obsolete worker can still dispatch');
    {
      const a = await worker('r-a'), b = await worker('r-b');
      await a.run(); later(MIN);
      S.sim.deposit('USDT', 100);
      const h = a.hold('granted');
      const ra = a.run(['granted']);
      await h.arrived.promise;
      const cid = (await q('SELECT client_order_id FROM live_orders ORDER BY id DESC LIMIT 1'))[0].client_order_id;
      a.proxy.partition(); mark('r-a partitioned (process alive, has not observed)');
      await terminateLock(a);
      const p = await cli('pause', '--name', NAME, '--reason', 'r');
      later(MIN); await b.run();
      later(MIN); await b.run();
      const res = await cli(...resolveArgs(cid, 'no order visible on exchange after 2 lookups'));
      const st = await cli('status');
      const resume = await cli('resume', '--name', NAME);
      later(MIN); await b.run(); mark('r-b cycle after resume');
      h.release.resolve(); mark('r-a released');
      await sleep(800); a.proxy.heal(); await ra.catch(() => {});
      for (let k = 0; k < 3; k++) { later(MIN); await b.run(); }
      const final = await snap();
      record({ pause: p.out, resolve: res.out, statusAfterResolve: st.out, resume: resume.out, final: { submissions: final.submissions, economicPurchases: final.economicPurchases, simAccepted: final.simAccepted, orders: final.orders, flows: final.flows, fills: final.fills.length, btcShare: final.btcShare, booksMatch: booksMatch(final), lastCycle: final.lastCycle } });
    }

    // 4c: worker truly stopped, but acceptance is ambiguous (lost ack, order hidden for 30 min).
    await reset('4c resolve while acceptance remains ambiguous (lost ack, hidden order)');
    {
      const a = await worker('r-a');
      await a.run(); later(MIN);
      S.sim.deposit('USDT', 100);
      S.sim.loseNextAck = true; S.sim.visibilityDelayMs = 30 * MIN;
      await a.run();
      for (let k = 0; k < 12; k++) { later(MIN); await a.run(); }
      const cid = (await q('SELECT client_order_id FROM live_orders'))[0].client_order_id;
      await a.stop(); mark('r-a stopped');
      const p = await cli('pause', '--name', NAME, '--reason', 'r');
      const res = await cli(...resolveArgs(cid, 'request timed out; 12 negative lookups over 12 min'));
      await cli('resume', '--name', NAME);
      const b = await worker('r-b');
      later(MIN); await b.run();
      later(20 * MIN); await b.run(); later(MIN); await b.run(); later(MIN); await b.run();
      const final = await snap();
      record({ pause: p.out, resolve: res.out, final: { submissions: final.submissions, economicPurchases: final.economicPurchases, simAccepted: final.simAccepted, orders: final.orders, flows: final.flows, btcShare: final.btcShare, booksMatch: booksMatch(final), lastCycle: final.lastCycle } });
    }
  },

  // 4d. As 4c, but the account endpoint lags like the order lookup (balance excludes the hidden fill until visible).
  async resolveStale() {
    await reset('4d resolve while acceptance is ambiguous; balance lags with the order');
    const a = await worker('r-a');
    await a.run(); later(MIN);
    S.sim.deposit('USDT', 100);
    S.sim.loseNextAck = true; S.sim.visibilityDelayMs = 30 * MIN;
    await a.run();
    S.staleAccount = [{ asset: 'USDT', free: 100, locked: 0 }];
    for (let k = 0; k < 12; k++) { later(MIN); await a.run(); }
    const cid = (await q('SELECT client_order_id FROM live_orders'))[0].client_order_id;
    await a.stop(); mark('r-a stopped');
    await cli('pause', '--name', NAME, '--reason', 'r');
    const res = await cli(...resolveArgs(cid, 'request timed out; 12 negative lookups over 12 min'));
    await cli('resume', '--name', NAME);
    const b = await worker('r-b');
    later(MIN); await b.run();
    S.staleAccount = null; // order and its fill become visible
    later(20 * MIN); await b.run(); later(MIN); await b.run(); later(MIN); await b.run();
    const final = await snap();
    record({ resolve: res.out, final: { submissions: final.submissions, economicPurchases: final.economicPurchases, orders: final.orders, flows: final.flows, fills: final.fills.length, btcShare: final.btcShare, booksMatch: booksMatch(final), lastCycle: final.lastCycle } });
  },

  // 5. Disable while a grant is outstanding and unobserved; Disable while fills are incomplete.
  async disable() {
    await reset('5a Disable during an unobserved dispatch grant');
    {
      const a = await worker('d-a'), b = await worker('d-b');
      await a.run(); later(MIN);
      S.sim.deposit('USDT', 100);
      S.sim.tradesPerOrder = 3;
      const h = a.hold('granted');
      const ra = a.run(['granted']);
      await h.arrived.promise;
      a.proxy.partition(); await terminateLock(a);
      const d = await cli('disable', '--name', NAME);
      h.release.resolve(); await sleep(800); a.proxy.heal(); await ra.catch(() => {});
      S.tradesHidden = true;
      later(MIN); await b.run();
      const mid = await snap();
      S.tradesHidden = false;
      later(MIN); await b.run();
      later(MIN); await b.run();
      const st = await cli('status');
      const final = await snap();
      record({ disable: d.out, whileTradesHidden: { orders: mid.orders, lastCycle: mid.lastCycle }, statusAfter: st.out, final: { submissions: final.submissions, orders: final.orders, fills: final.fills.length, flows: final.flows, booksMatch: booksMatch(final), lastCycle: final.lastCycle, cyclesAfterResolved: (await q("SELECT count(*)::int n FROM live_cycles WHERE status='DISABLED'"))[0].n } });
    }
  },
};

async function main() {
  const which = process.argv.slice(2);
  const guard = setTimeout(() => { console.error('harness timeout'); for (const w of workers) w.proc.kill('SIGKILL'); process.exit(2); }, 240000);
  guard.unref();
  await migrate(admin);
  for (let i = 0; i < bars.length; i += 400) await upsertCandles(admin, 'binance', 'BTCUSDT', bars.slice(i, i + 400));
  for (const name of which.length ? which : Object.keys(scenarios)) await scenarios[name]();
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(async () => { for (const w of workers) await w.stop(); await admin.end(); });
