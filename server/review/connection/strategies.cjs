#!/usr/bin/env node
/* Live execution of every registered BTC/USDT Spot strategy, on the local simulator and a disposable database.
 *
 * For each strategy: create the account PAUSED with that strategy, run a cycle (the decision is computed and its
 * order reaches the execution layer, which refuses it while paused), "restart" (a new engine instance, state only
 * from the database), start trading, run the decision cycle, and check the exact orders that reached the simulator.
 * Candles are synthetic and shaped so that the strategy's own rule decides something specific; the expected decision
 * is computed from the strategy's pure functions on the same candles, never from the engine.
 *
 *   DATABASE_URL=postgres://rev:rev@127.0.0.1:5438/strategies_test node review/connection/strategies.cjs [case...]
 */
require('reflect-metadata');
const { Pool } = require('pg');
const { migrate } = require('../../dist/db/migrate');
const { upsertCandles, loadCandles } = require('../../dist/db/candles');
const { SimExchange } = require('../../dist/live/sim-exchange');
const { LiveEngine } = require('../../dist/live/live-engine');
const { createLiveAccount, activateLiveAccount, ACTIVATION_PHRASE, changeLiveStrategy } = require('../../dist/live/accounts');
const { LIVE_STRATEGIES, standingTarget, latestDailyCloseBar } = require('../../dist/live/allocation');
const { ALL_STRATEGIES, RESEARCH, getStrategy, getLadder, H5_PARAMS } = require('../../dist/strategy/registry');
const { dailyCloses } = require('../../dist/strategy/daily');
const { ensembleState } = require('../../dist/strategy/ensemble');
const { lotExpectedNet, lotTarget } = require('../../dist/strategy/ladder');

const URL_ = process.env.DATABASE_URL;
if (!URL_ || !/_test$/.test(new URL(URL_).pathname)) throw new Error('DATABASE_URL must name a disposable *_test database');
const pool = new Pool({ connectionString: URL_ });
const H = 3600e3, D = 24 * H;
const q = (sql, p) => pool.query(sql, p).then((r) => r.rows);
const results = [];
let C; // current case

// ---------------------------------------------------------------------------------------------- helpers
const D0 = Date.UTC(2026, 11, 1); // a UTC midnight: the daily close used by the daily strategies
function bars(closes, endOpen) {
  // closes[i] for consecutive hourly bars ending with the bar opening at endOpen
  return closes.map((c, i) => ({ openTime: endOpen - (closes.length - 1 - i) * H, open: c, high: c, low: c, close: c, volume: 1, quoteVolume: c, takerBuyBase: 0.5 }));
}
/** Hourly closes from a daily path: each day's 24 hourly closes interpolate to that day's close (the 23:00 bar). */
function hourlyFromDaily(daily, wiggle = 0) {
  const out = [];
  for (let d = 0; d < daily.length; d++) {
    const prev = d ? daily[d - 1] : daily[0];
    for (let h = 1; h <= 24; h++) out.push(prev + ((daily[d] - prev) * h) / 24 + (h < 24 ? wiggle * Math.sin(d * 24 + h) : 0));
  }
  return out;
}
async function seed(list) {
  await q('TRUNCATE candles');
  for (let i = 0; i < list.length; i += 400) await upsertCandles(pool, 'binance', 'BTCUSDT', list.slice(i, i + 400));
}
async function newCase(name, strategyId, { usdt = 1000, btc = 0, price, clock }) {
  await q('TRUNCATE live_ladder_lots, live_ladder_state, live_fills, live_orders, live_cash_flows, live_ledger, live_equity, live_cycles, live_accounts, system_events RESTART IDENTITY CASCADE');
  const sim = new SimExchange();
  C = { name, strategyId, sim, clock, checks: [], orders: [], log: [] };
  sim.now = () => C.clock;
  sim.setBook('BTCUSDT', price);
  sim.setBook('BTCUSDC', price);
  sim.setBook('USDCUSDT', 1);
  if (usdt) sim.deposit('USDT', usdt);
  if (btc) sim.deposit('BTC', btc);
  // Created like the dashboard does: account row, then PAUSED, strategy selected through the same operation.
  const id = await createLiveAccount(pool, { name: 'acct', environment: 'testnet', strategyId: LIVE_STRATEGIES[0] });
  await q(`UPDATE live_accounts SET state='paused', pause_reason='connected from the dashboard; trading not started' WHERE id=$1`, [id]);
  const sel = await changeLiveStrategy(pool, id, strategyId);
  C.id = id;
  check('selection stored, account paused', (await q('SELECT strategy_id, state FROM live_accounts WHERE id=$1', [id]))[0].strategy_id === strategyId && sel.state === 'paused');
  return C;
}
function engine() {
  return new LiveEngine(pool, C.sim, C.id, { now: () => C.clock, loadBars: (f, t) => loadCandles(pool, 'binance', 'BTCUSDT', f, t), recvWindowMs: 5000 });
}
const subs = () => C.sim.calls.filter((c) => c.startsWith('order:')).length;
async function cycle(e, label) {
  const before = subs();
  const r = await e.cycle('test');
  const sent = C.sim.orders.slice(before).map((o) => ({ side: o.side, qty: o.executedQty, price: o.price, status: o.status, quote: +o.cummulativeQuoteQty.toFixed(2) }));
  const row = (await q('SELECT status, waiting_for, notes, plan FROM live_cycles WHERE id=$1', [r.cycleId]))[0];
  C.log.push({ step: label, status: row.status, waitingFor: row.waiting_for, planned: (row.plan?.legs ?? []).map((l) => `${l.purpose} ${l.side} ${l.quantity} @ ${l.price}`), skipped: (row.plan?.skipped ?? []).map((s) => `${s.what}: ${s.reason}`), sent, notes: row.notes });
  return { r, row, sent };
}
function check(name, ok, detail) {
  C.checks.push({ name, ok: !!ok, ...(ok ? {} : { detail }) });
}
async function start() {
  await activateLiveAccount(pool, 'acct', ACTIVATION_PHRASE('acct', 'testnet'), 'strategy verification');
}
const balances = () => Object.fromEntries([...C.sim.balances.entries()].map(([k, v]) => [k, +(v.free + v.locked).toFixed(8)]));
const share = (px) => {
  const b = balances();
  const eq = (b.USDT ?? 0) + (b.BTC ?? 0) * px;
  return eq ? ((b.BTC ?? 0) * px) / eq : 0;
};
async function done() {
  const lots = await q('SELECT level, status, qty_net, cost_usdt, sold_qty, proceeds_usdt, realized_pnl, exit_target_pct FROM live_ladder_lots ORDER BY id');
  const ledger = Object.fromEntries((await q(`SELECT asset, qty FROM live_ledger WHERE account_id=$1 AND qty<>0`, [C.id])).map((r) => [r.asset, +r.qty.toFixed(8)]));
  const flows = (await q(`SELECT asset, amount FROM live_cash_flows WHERE account_id=$1 ORDER BY id`, [C.id])).map((f) => `${f.amount > 0 ? '+' : ''}${+f.amount.toFixed(8)} ${f.asset}`);
  const b = balances();
  check('ledger equals simulator balances', ['BTC', 'USDT'].every((k) => Math.abs((ledger[k] ?? 0) - (b[k] ?? 0)) < 1e-8), { ledger, b });
  results.push({ case: C.name, strategy: C.strategyId, verdict: RESEARCH[C.strategyId]?.verdict, submissions: subs(), orders: C.sim.orders.map((o) => `${o.side} ${o.executedQty} @ ${o.price} ${o.status}`), flows, final: b, ledger, lots, steps: C.log, checks: C.checks });
}

// ---------------------------------------------------------------------------------------------- cases
const dc = D0 - H; // the 23:00 bar whose close is the D0 daily close
const after = D0 + 10 * 60e3; // 00:10 UTC

const CASES = {
  // H2: 130 rising days -> close above the 100-day SMA -> 100 % BTC. Paused: planned, not sent. Restart + start: sent.
  async h2() {
    const daily = Array.from({ length: 130 }, (_, d) => 40000 + d * 100);
    await seed(bars(hourlyFromDaily(daily), dc));
    await newCase('H2 trend: buy above the 100-day SMA', 'trend_sma100d@1', { price: daily.at(-1), clock: after });
    const t = standingTarget('trend_sma100d@1', await loadCandles(pool, 'binance', 'BTCUSDT', dc - 3000 * H, dc + H), dc);
    check('strategy rule says 100 % BTC (close > SMA100)', t.share === 1, t);
    const p = await cycle(engine(), 'paused cycle');
    check('paused: BUY planned, not sent', p.row.status === 'PAUSED' && p.row.plan.legs.some((l) => l.side === 'BUY') && subs() === 0, p.row);
    await start();
    C.clock += 60e3;
    const r = await cycle(engine(), 'after restart + start');
    check('one BUY reached the exchange and filled', r.sent.length === 1 && r.sent[0].side === 'BUY' && r.sent[0].status === 'FILLED', r.sent);
    check('BTC share now ~100 % (minus fee/rounding)', share(daily.at(-1)) > 0.97, share(daily.at(-1)));
    await done();
  },
  // H2 small balance: 3 USDT is below the 5 USDT exchange minimum: waits with the amount, nothing sent.
  async h2small() {
    const daily = Array.from({ length: 130 }, (_, d) => 40000 + d * 100);
    await seed(bars(hourlyFromDaily(daily), dc));
    await newCase('H2 small balance (3 USDT)', 'trend_sma100d@1', { usdt: 3, price: daily.at(-1), clock: after });
    await start();
    const r = await cycle(engine(), 'active cycle');
    check('no order; waits for more USDT with the exchange minimum', subs() === 0 && /below the 5 USDT exchange minimum/.test(r.row.waiting_for ?? ''), r.row.waiting_for);
    await done();
  },
  // H3: hourly closes alternating ±1 % -> 30-day realized vol ≈ 94 % a year -> partial BTC share = 50 % / vol.
  async h3() {
    const hourly = Array.from({ length: 60 * 24 }, (_, i) => (i % 2 ? 50500 : 50000));
    const daily = [hourly.at(-1)];
    await seed(bars(hourly, dc));
    await newCase('H3 vol target: partial position', 'voltarget_50@1', { price: daily.at(-1), clock: after });
    const t = standingTarget('voltarget_50@1', await loadCandles(pool, 'binance', 'BTCUSDT', dc - 2000 * H, dc + H), dc);
    check('strategy rule gives a partial target (0 < share < 1)', t.share > 0.05 && t.share < 0.95, t);
    await cycle(engine(), 'paused cycle');
    await start();
    C.clock += 60e3;
    const r = await cycle(engine(), 'after restart + start');
    check('one BUY reached the exchange', r.sent.length === 1 && r.sent[0].side === 'BUY', r.sent);
    check(`BTC share ≈ target ${(t.share * 100).toFixed(1)} %`, Math.abs(share(daily.at(-1)) - t.share) < 0.02, { share: share(daily.at(-1)), target: t.share });
    await done();
  },
  // H5: 560 noisy days, then a breakout today (5-day high: a sub-model enters today) -> rebalance to the ensemble target.
  async h5() {
    const daily = Array.from({ length: 560 }, (_, d) => 30000 + 4000 * Math.sin(d / 9) + 1500 * Math.sin(d * 1.7) + d * 5);
    daily[daily.length - 1] = Math.max(...daily.slice(-6, -1)) * 1.03;
    await seed(bars(hourlyFromDaily(daily), dc));
    const st = ensembleState(dailyCloses(await loadCandles(pool, 'binance', 'BTCUSDT', dc - (H5_PARAMS.replayDays * 24 + 24) * H + H, dc + H), H5_PARAMS.replayDays).closes, H5_PARAMS);
    await newCase('H5 Donchian ensemble: signal-day rebalance', 'donchian_ens25@1', { price: daily.at(-1), clock: after });
    check('strategy rule: a sub-model changes today and the target is > 0', st.signalEvent && st.target > 0, { signal: st.signalEvent, target: st.target, models: st.models.map((m) => `${m.n}:${m.pos}`) });
    await cycle(engine(), 'paused cycle');
    await start();
    C.clock += 60e3;
    const r = await cycle(engine(), 'after restart + start');
    check('one BUY reached the exchange', r.sent.length === 1 && r.sent[0].side === 'BUY', r.sent);
    check(`BTC share ≈ ensemble target ${(st.target * 100).toFixed(1)} %`, Math.abs(share(daily.at(-1)) - st.target) < 0.02, { share: share(daily.at(-1)), target: st.target });
    await done();
  },
  // H6: today's close is a 10-day low -> buy; the next daily close is not a new low -> sell (one-day hold).
  async h6() {
    const daily = Array.from({ length: 40 }, (_, d) => 50000 + (d % 3) * 300);
    daily[daily.length - 1] = 47000;
    const next = 47500; // tomorrow: above the 10-day low
    const hourly = hourlyFromDaily([...daily, next]);
    await seed(bars(hourly.slice(0, -24), dc));
    await newCase('H6 10-day low: buy, then sell one day later', 'lowclose10_1d@1', { price: 47000, clock: after });
    await cycle(engine(), 'paused cycle');
    await start();
    C.clock += 60e3;
    const r1 = await cycle(engine(), 'day 1 after restart + start');
    check('10-day low close: BUY sent', r1.sent.length === 1 && r1.sent[0].side === 'BUY', r1.sent);
    await seed(bars(hourly, dc + D));
    C.sim.setBook('BTCUSDT', next);
    C.clock = after + D;
    const e2 = engine(); // restart again
    const r2 = await cycle(e2, 'day 2 (no new low), new engine');
    check('next close not a 10-day low: SELL sent (one-day hold over)', r2.sent.length === 1 && r2.sent[0].side === 'SELL', r2.sent);
    check('back to ~0 % BTC', share(next) < 0.01, share(next));
    await done();
  },
  // H4-A: 72 h high 50,000 -> close 48,400 is below L1 (-3 % = 48,500): buy a 1,000 USDT lot. Restart. Close 50,000:
  // the lot's 2 % net target is reached -> the lot (and only it) is sold. Lot closed with its P&L.
  async h4a() {
    const s = getLadder('ladder_fixed2@1');
    const t0 = D0 + 5 * H; // bar opening 05:00
    const hist = Array(80).fill(50000);
    hist[hist.length - 1] = 48400;
    await seed(bars(hist, t0));
    await newCase('H4-A: lot buy at L1, exit at the fixed 2 % target', 'ladder_fixed2@1', { usdt: 1500, price: 48400, clock: t0 + H + 5 * 60e3 });
    const p = await cycle(engine(), 'paused cycle (bar 05:00)');
    check('paused: L1 lot buy planned, not sent', p.row.status === 'PAUSED' && subs() === 0 && p.row.plan.legs.some((l) => l.purpose === 'ladder_buy'), p.row);
    await start();
    // Next bar decides again (the paused bar was decided and not replayed).
    await seed(bars([...hist, 48400], t0 + H));
    C.clock = t0 + 2 * H + 5 * 60e3;
    const r1 = await cycle(engine(), 'bar 06:00 after restart + start');
    const lot = (await q(`SELECT * FROM live_ladder_lots`))[0];
    check('L1 BUY of ≤ 1,000 USDT sent and a lot recorded from its fills', r1.sent.length === 1 && r1.sent[0].side === 'BUY' && lot && lot.level === 1 && lot.cost_usdt <= 1000 && lot.cost_usdt > 990, { sent: r1.sent, lot });
    const st1 = (await q('SELECT reference, armed FROM live_ladder_state'))[0];
    check('state settled: R frozen at 50,000, L1 disarmed', st1.reference === 50000 && st1.armed[0] === false && st1.armed[1] === true, st1);
    // Price recovers to 50,000: expected net ≈ +3 % ≥ 2 % target.
    await seed(bars([...hist, 48400, 50000], t0 + 2 * H));
    C.sim.setBook('BTCUSDT', 50000);
    C.clock = t0 + 3 * H + 5 * 60e3;
    const net = lotExpectedNet({ qtyNet: lot.qty_net, cost: lot.cost_usdt }, 50000, { feeBps: 10, slipBps: 1.5 });
    const r2 = await cycle(engine(), 'bar 07:00, new engine');
    const lot2 = (await q(`SELECT * FROM live_ladder_lots`))[0];
    check(`lot reached its 2 % target (expected net ${(net * 100).toFixed(2)} %): SELL of the lot's quantity sent`, net >= 0.02 && r2.sent.length === 1 && r2.sent[0].side === 'SELL' && Math.abs(r2.sent[0].qty - Math.floor(lot.qty_net * 1e5 + 1e-9) / 1e5) < 1e-9, { sent: r2.sent, lot2 });
    check('lot CLOSED with positive realized P&L and target 2 %', lot2.status === 'CLOSED' && lot2.realized_pnl > 0 && lot2.exit_target_pct === 0.02, lot2);
    const st2 = (await q('SELECT reference, armed FROM live_ladder_state'))[0];
    check('flat again: R trails (72 h high), all levels armed', st2.armed.every(Boolean), st2);
    await done();
  },
  // H4-B: same entry; price stays at 49,100 (≈ +1.2 % net). After 5 h: hold (target 2 %). After 25 h: the aged 1 %
  // target is reached -> sell. H4-A under the same prices holds (checked in h4aHold).
  async h4b() {
    const t0 = D0 + 5 * H;
    const hist = Array(80).fill(50000);
    hist[hist.length - 1] = 48400;
    await seed(bars(hist, t0));
    await newCase('H4-B: lot buy, hold at +1.2 %, exit after 24 h at the aged 1 % target', 'ladder_aging@1', { usdt: 1500, price: 48400, clock: t0 + H + 5 * 60e3 });
    await start();
    const e = engine();
    const r1 = await cycle(e, 'bar 05:00 (active)');
    check('L1 BUY sent', r1.sent.length === 1 && r1.sent[0].side === 'BUY', r1.sent);
    const lot = (await q(`SELECT * FROM live_ladder_lots`))[0];
    let path = [...hist];
    for (let h = 1; h <= 25; h++) path.push(49100);
    C.sim.setBook('BTCUSDT', 49100);
    await seed(bars(path.slice(0, hist.length + 5), t0 + 5 * H));
    C.clock = t0 + 6 * H + 5 * 60e3;
    const r2 = await cycle(engine(), 'bar 10:00 (lot age ~5 h), new engine');
    const net = lotExpectedNet({ qtyNet: lot.qty_net, cost: lot.cost_usdt }, 49100, { feeBps: 10, slipBps: 1.5 });
    check(`age 5 h: target 2 %, expected net ${(net * 100).toFixed(2)} %: hold, nothing sent`, net > 0.01 && net < 0.02 && r2.sent.length === 0, r2.row);
    await seed(bars(path, t0 + 25 * H));
    C.clock = t0 + 26 * H + 5 * 60e3;
    const r3 = await cycle(engine(), 'bar +25 h (lot age ~25 h), new engine');
    const lot2 = (await q(`SELECT * FROM live_ladder_lots`))[0];
    check('age ≥ 24 h: aged 1 % target reached: SELL of the lot sent, lot CLOSED at target 1 %', r3.sent.length === 1 && r3.sent[0].side === 'SELL' && lot2.status === 'CLOSED' && lot2.exit_target_pct === 0.01 && lotTarget(getLadder('ladder_aging@1').ladder, 25) === 0.01, { sent: r3.sent, lot2 });
    await done();
  },
  // Contrast: H4-A on the same path keeps the lot at age 25 h (its target stays 2 %).
  async h4aHold() {
    const t0 = D0 + 5 * H;
    const hist = Array(80).fill(50000);
    hist[hist.length - 1] = 48400;
    await seed(bars(hist, t0));
    await newCase('H4-A on the H4-B path: no aging, holds at +1.2 % after 25 h', 'ladder_fixed2@1', { usdt: 1500, price: 48400, clock: t0 + H + 5 * 60e3 });
    await start();
    await cycle(engine(), 'bar 05:00 (active)');
    const path = [...hist, ...Array(25).fill(49100)];
    C.sim.setBook('BTCUSDT', 49100);
    await seed(bars(path, t0 + 25 * H));
    C.clock = t0 + 26 * H + 5 * 60e3;
    const r = await cycle(engine(), 'bar +25 h');
    const lot = (await q(`SELECT * FROM live_ladder_lots`))[0];
    check('H4-A holds (2 % target, no aging)', r.sent.length === 0 && lot.status === 'OPEN', { row: r.row, lot });
    await done();
  },
  // H4 with a lost acknowledgement: the buy executes but the response is lost. The decision stays pending (no settle
  // on a guess); reconciliation books the fills; the lot is rebuilt from them once and the state then settles.
  async h4unknown() {
    const t0 = D0 + 5 * H;
    const hist = Array(80).fill(50000);
    hist[hist.length - 1] = 48400;
    await seed(bars(hist, t0));
    await newCase('H4-B: lot buy with a lost response, then reconciled', 'ladder_aging@1', { usdt: 1500, price: 48400, clock: t0 + H + 5 * 60e3 });
    await start();
    C.sim.loseNextAck = true;
    const r1 = await cycle(engine(), 'bar 05:00, response lost');
    const pend = (await q('SELECT pending IS NOT NULL p, armed FROM live_ladder_state'))[0];
    check('order outcome unknown: no lot yet, decision pending (not settled)', (await q('SELECT count(*)::int n FROM live_ladder_lots'))[0].n === 0 && pend.p, { row: r1.row, pend });
    C.clock += 60e3;
    await cycle(engine(), 'next minute, new engine: reconciled');
    C.clock += 60e3;
    await cycle(engine(), 'next minute again');
    const lots = await q('SELECT * FROM live_ladder_lots');
    const st = (await q('SELECT pending IS NOT NULL p, armed FROM live_ladder_state'))[0];
    check('exactly one lot, from the booked fills; one submission; state settled with L1 disarmed', lots.length === 1 && subs() === 1 && !st.p && st.armed[0] === false, { lots, st, subs: subs() });
    await done();
  },
  // H4 small balance: 90 USDT and a triggered L1: the strategy skips (lot is 1,000 USDT); the account waits and says so.
  async h4small() {
    const t0 = D0 + 5 * H;
    const hist = Array(80).fill(50000);
    hist[hist.length - 1] = 48400;
    await seed(bars(hist, t0));
    await newCase('H4-A small balance (90 USDT)', 'ladder_fixed2@1', { usdt: 90, price: 48400, clock: t0 + H + 5 * 60e3 });
    await start();
    const r = await cycle(engine(), 'bar 05:00 (active)');
    check('no order sent', subs() === 0, C.sim.calls);
    check('decision is the strategy\'s skip ("only 90.00 USDT free")', r.row.notes.some((n) => /only 90\.00 USDT free/.test(n)), r.row.notes);
    check('waiting reason names the 1,000 USDT lot and the 90 USDT available', /1000 USDT free for a lot/.test(r.row.waiting_for ?? '') && /90\.00 USDT free/.test(r.row.waiting_for ?? ''), r.row.waiting_for);
    await done();
  },
};

(async () => {
  await migrate(pool);
  const which = process.argv.slice(2);
  const ids = ALL_STRATEGIES.map((s) => s.id);
  console.log(`registered Spot strategies (live-selectable): ${ids.join(', ')}`);
  console.log(`LIVE_STRATEGIES equals the registry: ${JSON.stringify(ids) === JSON.stringify(LIVE_STRATEGIES)}`);
  for (const [k, f] of Object.entries(CASES)) {
    if (which.length && !which.includes(k)) continue;
    try {
      await f();
    } catch (e) {
      results.push({ case: k, error: e.stack });
    }
  }
  let failed = 0;
  for (const r of results) {
    console.log(`\n=== ${r.case} [${r.strategy ?? ''}, research verdict: ${r.verdict ?? '-'}]`);
    if (r.error) {
      failed++;
      console.log(r.error);
      continue;
    }
    for (const s of r.steps) console.log(`  ${s.step}: ${s.status} — ${s.waitingFor ?? ''}\n    planned: ${s.planned.join(' | ') || '-'}${s.skipped.length ? `\n    skipped: ${s.skipped.join(' | ')}` : ''}\n    sent: ${JSON.stringify(s.sent)}${s.notes?.length ? `\n    notes: ${s.notes.join(' · ')}` : ''}`);
    console.log(`  simulator submissions ${r.submissions}; orders ${JSON.stringify(r.orders)}; external flows ${JSON.stringify(r.flows)}; final ${JSON.stringify(r.final)}; ledger ${JSON.stringify(r.ledger)}`);
    if (r.lots.length) console.log(`  lots ${JSON.stringify(r.lots)}`);
    for (const c of r.checks) {
      if (!c.ok) failed++;
      console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.name}${c.ok ? '' : ` :: ${JSON.stringify(c.detail).slice(0, 600)}`}`);
    }
  }
  console.log(`\n${failed} failed check(s)`);
  await pool.end();
  process.exit(failed ? 1 : 0);
})();
