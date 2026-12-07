require('reflect-metadata');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { Pool } = require('pg');
const { migrate } = require('../../dist/db/migrate');
const { upsertCandles } = require('../../dist/db/candles');
const { LiveController } = require('../../dist/live/live.controller');
const { SimExchange } = require('../../dist/live/sim-exchange');
const { createLiveAccount, activateLiveAccount, disableLiveAccount, resolveLiveNoOrder, ACTIVATION_PHRASE } = require('../../dist/live/accounts');
assert.match(new URL(process.env.DATABASE_URL).pathname, /recovery_test$/);
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const H = 3600000;
const end = Date.UTC(2026, 5, 1);
const bars = Array.from({ length: 2500 }, (_, i) => { const close = 40000 + i; return { openTime: end - (2500 - i) * H, open: close, high: close, low: close, close, volume: 1 }; });
let clock, sim, dispatches, lookups, events, id, workers = [], runNo = 0, holdAck, beforeSubmission, tradeHidden, accountOverride;
const show = (label, value) => console.log(JSON.stringify({ label, ...value }));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function q(sql, params) { return (await pool.query(sql, params)).rows; }
function worker(name) {
    const proc = fork(require.resolve('./live-recovery-worker.cjs'), [name], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    workers.push(proc);
    let wait;
    proc.on('message', async (m) => {
        if (m.event) {
            events.push(m.event);
            return;
        }
        if (m.done) {
            if (m.err)
                wait.reject(Error(m.err));
            else
                wait.resolve();
            return;
        }
        try {
            let value;
            if (m.method === 'afterSubmitting') {
                beforeSubmission.arrived.resolve();
                await beforeSubmission.release.promise;
            }
            else if (m.method === 'newOrder') {
                const record = { worker: name, pid: proc.pid, id: m.args[0].newClientOrderId, side: m.args[0].side, symbol: m.args[0].symbol, dispatch: clock };
                dispatches.push(record);
                try {
                    value = await sim.newOrder(...m.args);
                    if (holdAck && dispatches.length === 1) {
                        holdAck.arrived.resolve();
                        await holdAck.release.promise;
                    }
                }
                finally {
                    record.response = clock;
                }
            }
            else if (m.method === 'queryOrder') {
                value = await sim.queryOrder(...m.args);
                lookups.push({ clock, id: m.args[1], found: !!value });
            }
            else if (m.method === 'myTrades' && tradeHidden)
                value = [];
            else if (m.method === 'account' && accountOverride)
                value = await accountOverride();
            else
                value = await sim[m.method](...m.args);
            proc.send({ reply: m.rpc, value });
        }
        catch (e) {
            if (proc.connected)
                proc.send({ reply: m.rpc, error: { name: e.constructor.name, code: e.code, message: e.message } });
        }
    });
    return { pid: proc.pid, run(gate = false) { return new Promise((resolve, reject) => { wait = { resolve, reject }; proc.send({ tick: ++runNo, now: clock, gate }); }); }, async stop() { if (proc.exitCode !== null || proc.signalCode !== null)
            return; await new Promise(r => { proc.once('exit', r); proc.kill(); }); } };
}
const later = (ms) => clock += ms;
const admin = new LiveController({ pool }, { exchangeFor: () => sim });
const pause = () => admin.pause(id, { reason: 'audit' }, { socket: { remoteAddress: '127.0.0.1' } });
async function reset() {
    const old = workers;
    workers = [];
    await Promise.all(old.map(p => new Promise(r => { if (p.exitCode !== null || p.signalCode !== null)
        return r(); p.once('exit', r); p.kill(); })));
    await q('TRUNCATE live_fills,live_orders,live_cash_flows,live_ledger,live_equity,live_cycles,live_accounts RESTART IDENTITY CASCADE');
    id = await createLiveAccount(pool, { name: 'audit', environment: 'testnet', strategyId: 'trend_sma100d@1', limits: { maxExposure: .4 } });
    await activateLiveAccount(pool, 'audit', ACTIVATION_PHRASE('audit', 'testnet'), 'synthetic');
    clock = end + 600000;
    sim = new SimExchange();
    sim.now = () => clock;
    sim.setBook('BTCUSDT', 42500);
    sim.setBook('BTCUSDC', 42500);
    sim.setBook('USDCUSDT', 1);
    dispatches = [];
    lookups = [];
    events = [];
    holdAck = undefined;
    beforeSubmission = undefined;
    tradeHidden = false;
    accountOverride = undefined;
}
async function snapshot() {
    return {
        dispatches: structuredClone(dispatches), lookups: [...lookups], events: [...events],
        actual: structuredClone([...sim.balances]), accepted: sim.orders.map(o => ({ client: o.clientOrderId, status: o.status, qty: o.executedQty, fees: o.trades.map(t => [t.commission, t.commissionAsset]) })),
        orders: await q('SELECT client_order_id,status,exchange_status,executed_qty,not_found_count,last_error FROM live_orders ORDER BY id'),
        ledger: await q('SELECT asset,qty FROM live_ledger ORDER BY asset'),
        flows: await q('SELECT asset,amount,source FROM live_cash_flows ORDER BY id'),
        fills: await q('SELECT trade_id,qty,commission,commission_asset,commission_usdt FROM live_fills ORDER BY id'),
        cycles: await q('SELECT id,status,waiting_for FROM live_cycles ORDER BY id')
    };
}
async function terminate(name) {
    const killed = await q("SELECT pg_terminate_backend(pid) AS ok FROM pg_stat_activity WHERE application_name=$1 AND backend_type='client backend' AND (state='idle in transaction' OR pid IN (SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted))", [name]);
    assert.equal(killed.length, 1);
}
function checkBooks(s, nFlows, nSends, nFills) {
    assert.equal(s.flows.length, nFlows);
    assert.equal(s.dispatches.length, nSends);
    assert.equal(s.fills.length, nFills);
    for (const [asset, b] of s.actual)
        assert.ok(Math.abs(s.ledger.find(x => x.asset === asset).qty - b.free - b.locked) < 1e-8);
}
async function delayed(stale) {
    await reset();
    let a = worker('hidden-a');
    await a.run();
    sim.deposit('USDT', 100);
    later(60000);
    sim.loseNextAck = true;
    sim.visibilityDelayMs = 15 * 60000;
    tradeHidden = true;
    await a.run();
    for (let k = 0; k < 5; k++) {
        later(60000);
        await a.run();
    }
    await a.stop();
    a = worker('hidden-b');
    for (let k = 0; k < 5; k++) {
        later(60000);
        await a.run();
    }
    const boundary = await snapshot();
    assert.equal(boundary.orders[0].status, 'UNKNOWN');
    assert.equal(boundary.lookups.length, 10);
    let staleReads = 0;
    if (stale)
        accountOverride = async () => {
            staleReads++;
            return { balances: [{ asset: 'USDT', free: 100, locked: 0 }], takerCommission: .001 };
        };
    for (let k = 0; k < 3; k++) {
        later(60000);
        await a.run();
    }
    const hidden = await snapshot();
    assert.equal(hidden.orders[0].status, 'UNKNOWN');
    assert.equal(hidden.cycles.at(-1).status, 'WAITING');
    assert.match(hidden.cycles.at(-1).waiting_for, /outcome unknown/);
    assert.equal(hidden.lookups.length, 13);
    assert.equal(hidden.flows.length, 1);
    assert.equal(hidden.dispatches.length, 1);
    assert.equal(hidden.fills.length, 0);
    assert.equal(staleReads, 0);
    if (stale)
        await disableLiveAccount(pool, 'audit');
    else
        await pause();
    later(3 * 60000);
    tradeHidden = false;
    accountOverride = undefined;
    await a.run();
    await a.run();
    const final = await snapshot();
    checkBooks(final, 1, 1, 1);
    assert.equal(final.orders[0].status, 'FILLED');
    assert.equal(final.fills[0].commission_asset, 'BTC');
    assert.equal(final.fills[0].commission, sim.orders[0].trades[0].commission);
    show(stale ? 'hidden order, stale account endpoint, then Disable' : 'hidden order, then Pause', { boundary, hidden, final });
}
async function noOrder() {
    await reset();
    const a = worker('drop-a');
    await a.run();
    later(60000);
    sim.deposit('USDT', 100);
    sim.dropNextRequest = true;
    await a.run();
    for (let k = 0; k < 16; k++) {
        later(60000);
        await a.run();
    }
    const waiting = await snapshot();
    const cid = waiting.orders[0].client_order_id;
    assert.equal(waiting.orders[0].status, 'UNKNOWN');
    assert.equal(waiting.dispatches.length, 1);
    assert.equal(sim.orders.length, 0);
    await pause();
    await assert.rejects(resolveLiveNoOrder(pool, 'audit', cid, '', 'negative lookups alone'));
    await a.stop();
    // Since migration 011 an operator statement cannot release an order: a timed-out request may have been accepted.
    await assert.rejects(resolveLiveNoOrder(pool, 'audit', cid, `WORKER STOPPED AND ORDER NOT ACCEPTED ${cid}`, 'Simulator drop before accept; original dispatch returned and worker stopped'), /acceptance cannot be excluded/);
    const resolved = await snapshot();
    assert.equal(resolved.orders[0].status, 'UNKNOWN');
    later(60000);
    await worker('drop-b').run();
    const final = await snapshot();
    checkBooks(final, 1, 1, 0);
    assert.equal(sim.orders.length, 0);
    assert.equal(final.cycles.at(-1).status, 'WAITING');
    show('request dropped by simulator (timeout): stays blocked; operator statement refused', { waiting, resolved, final });
}
async function twoWorkers() {
    await reset();
    const a = worker('crash-a'), b = worker('crash-b');
    await a.run();
    later(60000);
    sim.deposit('USDT', 100);
    holdAck = { arrived: deferred(), release: deferred() };
    const running = a.run();
    await holdAck.arrived.promise;
    await b.run(); // healthy lock excludes B
    assert.equal((await snapshot()).cycles.length, 2);
    await terminate('crash-a');
    assert.equal((await pause()).state, 'pause pending');
    later(60000);
    await b.run(); // takes over with A still awaiting its exchange response
    const takeover = await snapshot();
    assert.equal(takeover.dispatches[0].response, undefined);
    checkBooks(takeover, 1, 1, 1);
    assert.equal((await admin.overview()).accounts[0].state, 'paused');
    later(60000);
    holdAck.release.resolve();
    await running;
    later(60000);
    await b.run();
    const first = await snapshot();
    checkBooks(first, 1, 1, 1);
    await admin.resume(id, { socket: { remoteAddress: '127.0.0.1' } });
    later(60000);
    sim.deposit('USDT', 100);
    await Promise.all([a.run(), b.run()]);
    later(60000);
    await b.run();
    const final = await snapshot();
    checkBooks(final, 2, 2, 2);
    assert.deepEqual(final.flows.map(f => f.amount), [100, 100]);
    show('OS workers and equal-deposit control', { pids: [a.pid, b.pid], takeover, final });
}
async function staleWorkerFlow() {
    await reset();
    const a = worker('flow-a'), b = worker('flow-b');
    await a.run();
    later(60000);
    sim.deposit('USDT', 100);
    beforeSubmission = { arrived: deferred(), release: deferred() };
    const running = a.run('ledger');
    await beforeSubmission.arrived.promise;
    await terminate('flow-a');
    later(1000);
    await b.run();
    const takeover = await snapshot();
    checkBooks(takeover, 1, 1, 1);
    later(1000);
    beforeSubmission.release.resolve();
    await running;
    const resumed = await snapshot();
    assert.equal(resumed.dispatches.length, 1);
    checkBooks(resumed, 1, 1, 1);
    assert.equal(resumed.orders.length, 1);
    later(60000);
    await b.run();
    show('stale worker writes after lock loss', { takeover, resumed, final: await snapshot() });
}
async function pauseRace(asset) {
    await reset();
    const a = worker('pause-a');
    await a.run();
    later(60000);
    sim.deposit(asset, asset === 'USDT' ? 100 : 50);
    sim.nextFillFraction = .5;
    sim.tradesPerOrder = 2;
    sim.loseNextAck = true;
    // Delayed HTTP acknowledgement of an accepted partial IOC. The response, when released, reports a timeout.
    const x = sim.newOrder.bind(sim);
    holdAck = { arrived: deferred(), release: deferred() };
    sim.newOrder = async (...args) => { try {
        return await x(...args);
    }
    catch (e) {
        if (dispatches.length === 1) {
            holdAck.arrived.resolve();
            await holdAck.release.promise;
        }
        throw e;
    } };
    const run = a.run();
    await holdAck.arrived.promise;
    const pending = await pause();
    assert.equal(pending.state, 'pause pending');
    assert.equal((await admin.overview()).accounts[0].state, 'pause pending');
    later(20000);
    holdAck.release.resolve();
    await run;
    const paused = await pause();
    assert.equal(paused.state, 'paused');
    const pausedAt = clock;
    tradeHidden = true;
    later(30000);
    await a.run();
    assert.equal((await snapshot()).orders[0].status, 'RECONCILING');
    tradeHidden = false;
    sim.tradeView = (_id, t) => [...t, ...t];
    later(60000);
    await a.run();
    later(60000);
    await a.run();
    const s = await snapshot();
    checkBooks(s, 1, 1, 2);
    assert.ok(s.dispatches[0].dispatch < pausedAt);
    assert.ok(s.dispatches[0].response <= pausedAt);
    show('healthy-lock Pause ' + asset, { pausedAt, final: s });
}
async function pauseBroken(asset) {
    await reset();
    const a = worker('fence-a');
    await a.run();
    later(60000);
    sim.deposit(asset, asset === 'USDT' ? 100 : 50);
    beforeSubmission = { arrived: deferred(), release: deferred() };
    const run = a.run(true);
    await beforeSubmission.arrived.promise;
    await terminate('fence-a');
    later(1000);
    const pending = await pause();
    assert.equal(pending.state, 'pause pending');
    assert.equal((await admin.overview()).accounts[0].state, 'pause pending');
    const pendingAt = clock;
    later(1000);
    beforeSubmission.release.resolve();
    await run;
    await a.stop();
    const b = worker('fence-b');
    later(60000);
    await b.run();
    const takeover = await snapshot();
    assert.equal(takeover.dispatches.length, 0);
    // The worker that held the grant recorded that it did not send; past the signed deadline the scheduler
    // releases the order on that evidence, and Pause is confirmed without an operator statement.
    assert.equal(takeover.orders[0].status, 'NOT_SENT');
    assert.equal((await admin.overview()).accounts[0].state, 'paused');
    const confirmed = await pause();
    assert.equal(confirmed.state, 'paused');
    await b.run();
    const final = await snapshot();
    checkBooks(final, 1, 0, 0);
    show('Pause after connection loss ' + asset, { pendingAt, takeover, final });
}
async function disable() {
    await reset();
    const a = worker('disable-a');
    await a.run();
    later(60000);
    sim.deposit('USDT', 100);
    sim.loseNextAck = true;
    sim.visibilityDelayMs = 120000;
    await a.run();
    await disableLiveAccount(pool, 'audit');
    later(180000);
    await a.run();
    const s = await snapshot();
    const v = (await admin.overview()).accounts[0];
    assert.equal(s.lookups.length, 1);
    checkBooks(s, 1, 1, 1);
    assert.equal(v.state, 'disabled');
    assert.equal(v.orders[0].status, 'FILLED');
    show('disabled unresolved', { state: v.state, overviewOrder: v.orders[0], lastCycle: v.cycle.status, final: s });
}
async function main() {
    // Treat a broken rendezvous as a failed test rather than leaving worker processes alive.
    const limit = setTimeout(() => {
        console.error('Recovery fixture timed out');
        for (const worker of workers)
            worker.kill();
        process.exit(1);
    }, 45000);
    limit.unref();
    await migrate(pool);
    for (let i = 0; i < bars.length; i += 400)
        await upsertCandles(pool, 'binance', 'BTCUSDT', bars.slice(i, i + 400));
    await delayed(false);
    await delayed(true);
    await noOrder();
    await twoWorkers();
    await staleWorkerFlow();
    for (const asset of ['USDT', 'USDC']) {
        await pauseRace(asset);
        await pauseBroken(asset);
    }
    await disable();
    show('all independent assertions passed', {});
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => { for (const w of workers)
    w.kill(); await pool.end(); });
