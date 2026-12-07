/**
 * Deliverable check for the live execution layer (docs/LIVE.md §Verification), through the REAL LiveEngine, the real
 * Postgres schema and the real H3/H2 strategy code on real Binance BTCUSDT candles. Only Binance itself is replaced by
 * the deterministic SimExchange (same filters, fees, balance checks), because no real order may be placed.
 *
 *  H3 account (dedicated):
 *   1. zero-balance start                      → nothing to do, waits for a deposit
 *   2. 4 USDT deposit (below the 5 USDT minimum) → recorded as a deposit, order skipped with the reason
 *   3. 20 USDT top-up                          → buys BTC toward the H3 target of the updated equity
 *   4. outage of ~2 days (3 daily closes)      → missed interval recorded; acts on the current valid target only
 *   5. BTC deposit                             → too much BTC → sells down to target
 *   6. USDC deposit                            → USDC → BTC directly (BTCUSDC), rest USDC → USDT
 *   7. partial fill                            → remainder re-planned and completed next cycle
 *   8. accepted-but-unacknowledged order + restart → reconciled from Binance, no duplicate order
 *   9. request provably never sent (connection refused) → released after the signed dispatch deadline, re-planned
 *  11. request lost after sending (timeout)     → stays blocked; resolve-no-order explains the missing evidence
 *  10. pause / resume                          → paused cycle sends nothing
 *  H2 account: target cash → a USDT top-up stays USDT; a BTC deposit is sold to USDT.
 *  Invariants after every cycle: ledger == exchange balances; every deposit counted once; one order per clientOrderId.
 *
 * Run: docker compose exec db psql -U trader -c "CREATE DATABASE trader_verify_live"
 *      cd server && DATABASE_URL=postgres://trader:trader@localhost:5434/trader_verify_live node dist/verify/live-scenario.js
 */
import 'reflect-metadata';
import assert from 'assert';
import { Pool } from 'pg';
import { loadCandles, upsertCandles } from '../db/candles';
import { migrate } from '../db/migrate';
import { activateLiveAccount, createLiveAccount, disableLiveAccount, explainLiveOrder, setLivePause, ACTIVATION_PHRASE } from '../live/accounts';
import { LiveEngine } from '../live/live-engine';
import { SimExchange } from '../live/sim-exchange';
import { HOUR_MS } from '../strategy/types';

const T = (s: string) => Date.parse(s);
const f2 = (x: number) => x.toFixed(2);

async function main() {
  assert(process.env.DATABASE_URL?.includes('verify'), 'refusing to run outside a *verify* database');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  await migrate(pool);
  await pool.query(`TRUNCATE live_fills, live_orders, live_cash_flows, live_ledger, live_equity, live_cycles, live_accounts, candles RESTART IDENTITY CASCADE`);
  const src = new Pool({ connectionString: process.env.SOURCE_DATABASE_URL ?? 'postgres://trader:trader@localhost:5434/trader' });
  const bars = await loadCandles(src, 'binance', 'BTCUSDT', T('2026-07-01T00:00Z'), T('2026-12-07T10:00Z'));
  await src.end();
  for (let i = 0; i < bars.length; i += 500) await upsertCandles(pool, 'binance', 'BTCUSDT', bars.slice(i, i + 500));
  const closeAt = (t: number) => bars.filter((b) => b.openTime + HOUR_MS <= t).pop()!.close;

  let clock = T('2026-12-04T12:00:10Z');
  const ex = new SimExchange();
  ex.now = () => clock; // exchange time follows the scenario clock (trade times, updateTime, recvWindow)
  const setPrices = () => {
    const btc = closeAt(clock);
    ex.setBook('BTCUSDT', btc, 1);
    ex.setBook('BTCUSDC', btc * 1.0002, 2);
    ex.setBook('USDCUSDT', 0.9999, 1);
    ex.setBook('ETHUSDT', 1500, 2);
  };
  const loadBars = (from: number, to: number) => loadCandles(pool, 'binance', 'BTCUSDT', from, to);
  const mkEngine = (id: number, x: SimExchange) => new LiveEngine(pool, x, id, { loadBars, now: () => clock, log: () => undefined });

  const h3 = await createLiveAccount(pool, { name: 'sim-h3', environment: 'sim', strategyId: 'voltarget_50@1' });
  await activateLiveAccount(pool, 'sim-h3', ACTIVATION_PHRASE('sim-h3', 'sim'), 'verification scenario');
  let eng = mkEngine(h3, ex);
  const log: Record<string, unknown>[] = [];

  /** Run one cycle and check the invariants. */
  const step = async (label: string, e: LiveEngine, x: SimExchange, acct: number) => {
    setPrices();
    const r = await e.cycle('scenario');
    const ledger = new Map<string, number>((await pool.query(`SELECT asset, qty FROM live_ledger WHERE account_id=$1`, [acct])).rows.map((q) => [q.asset, q.qty]));
    if ((r.status === 'DONE' || r.status === 'PAUSED') && !r.orders.some((o) => o.status === 'UNKNOWN')) {
      for (const [asset, b] of x.balances) assert(Math.abs((ledger.get(asset) ?? 0) - (b.free + b.locked)) < 1e-9, `${label}: ledger ${asset} ${ledger.get(asset)} != exchange ${b.free + b.locked}`);
    }
    const cids = x.orders.map((o) => o.clientOrderId);
    assert.equal(new Set(cids).size, cids.length, `${label}: a clientOrderId was sent twice`);
    const p = r.plan;
    const row = {
      step: label, status: r.status, target: r.target?.share == null ? '—' : `${(r.target.share * 100).toFixed(1)}%`,
      equity: p ? f2(p.equityUsdt) : '—', btcShare: p?.currentShare == null ? '—' : `${(p.currentShare * 100).toFixed(1)}%`,
      flows: r.flows.map((q) => `${q.amount > 0 ? '+' : ''}${+q.amount.toFixed(8)} ${q.asset}`).join(', ') || '—',
      orders: r.orders.map((o) => `${o.clientOrderId}:${o.status}`).join(', ') || '—',
      planned: p?.legs.map((l) => `${l.side} ${l.quantity} ${l.symbol}`).join(', ') || '—',
      skipped: p?.skipped.map((s) => s.reason).join('; ').slice(0, 90) || '—',
      waitingFor: (r.waitingFor ?? '—').slice(0, 110),
    };
    log.push(row);
    console.log(`\n[${label}] ${r.status} | target ${row.target} | equity ${row.equity} | BTC ${row.btcShare}\n   flows: ${row.flows}\n   planned: ${row.planned}\n   orders: ${row.orders}\n   skipped: ${row.skipped}\n   waiting for: ${r.waitingFor ?? '—'}${r.notes.length ? `\n   notes: ${r.notes.join(' | ')}` : ''}`);
    return r;
  };

  // 1. zero balance
  let r = await step('1 zero-balance start', eng, ex, h3);
  assert.equal(r.flows.length, 0);
  assert.equal(r.orders.length, 0);
  assert.match(r.waitingFor!, /deposit/);

  // 2. 4 USDT
  clock += 60_000;
  ex.deposit('USDT', 4);
  r = await step('2 deposit 4 USDT (< 5 USDT minimum)', eng, ex, h3);
  assert.deepEqual(r.flows.map((q) => [q.asset, q.amount]), [['USDT', 4]]);
  assert.equal(r.orders.length, 0);
  assert.match(r.waitingFor!, /below the 5 USDT exchange minimum/);
  r = await step('2b same balance again', eng, ex, h3);
  assert.equal(r.flows.length, 0, 'no double counting');

  // 3. top-up 20 USDT
  clock += 60_000;
  ex.deposit('USDT', 20);
  r = await step('3 top-up 20 USDT', eng, ex, h3);
  assert.deepEqual(r.flows.map((q) => [q.asset, q.amount]), [['USDT', 20]]);
  assert.equal(r.orders.length, 1);
  assert.equal(r.orders[0].status, 'FILLED');
  const t3 = r.target!.share!;
  assert(Math.abs(r.plan!.legs[0].estNotionalUsdt - t3 * 24) < 0.2, 'buys target share of the UPDATED equity (24 USDT)');

  // 4. outage: next cycle 2 days later
  clock = T('2026-12-07T09:10:05Z');
  r = await step('4 restart after ~2-day outage', eng, ex, h3);
  assert(r.notes.some((n) => /missed interval/.test(n) && /3 daily close/.test(n)), 'missed interval recorded');
  assert.notEqual(r.target!.share, t3, 'target from the latest close, not the stale one');

  // 5. BTC deposit
  clock += 60_000;
  ex.deposit('BTC', 0.0005);
  r = await step('5 BTC deposit 0.0005', eng, ex, h3);
  assert.deepEqual(r.flows.map((q) => [q.asset, q.amount]), [['BTC', 0.0005]]);
  assert.equal(r.orders.length, 1);
  assert.equal(r.plan!.legs[0].side, 'SELL', 'too much BTC after the deposit: sells down to target');

  // 6. USDC deposit
  clock += 60_000;
  ex.deposit('USDC', 30);
  r = await step('6 USDC deposit 30', eng, ex, h3);
  assert.deepEqual(r.flows.map((q) => [q.asset, q.amount]), [['USDC', 30]]);
  const conv = r.plan!.legs.filter((l) => l.purpose === 'conversion');
  assert(conv.some((l) => l.symbol === 'BTCUSDC' && l.side === 'BUY'), 'USDC → BTC directly via BTCUSDC');
  assert(conv.some((l) => l.symbol === 'USDCUSDT' && l.side === 'SELL'), 'remaining USDC → USDT');
  assert(!r.plan!.legs.some((l) => l.symbol === 'BTCUSDT'), 'no BTC bought and sold in the same cycle');
  clock += 60_000;
  r = await step('6b next cycle after conversion', eng, ex, h3);

  // 7. partial fill
  clock += 60_000;
  ex.deposit('USDT', 40);
  ex.nextFillFraction = 0.4;
  r = await step('7 deposit 40 USDT, book fills only 40 %', eng, ex, h3);
  assert.equal(r.orders[0].status, 'PARTIALLY_FILLED_EXPIRED');
  clock += 60_000;
  r = await step('7b remainder next cycle', eng, ex, h3);
  assert.equal(r.orders.length, 1, 'remaining part bought');
  assert.equal(r.orders[0].status, 'FILLED');
  assert(Math.abs(r.plan!.currentShare! - r.target!.share!) < 0.15);

  // 8. accepted but ack lost, then restart
  clock += 60_000;
  ex.deposit('USDT', 25);
  ex.loseNextAck = true;
  const before = ex.orders.length;
  r = await step('8 deposit 25 USDT, order accepted but response lost', eng, ex, h3);
  assert.equal(r.orders[0].status, 'UNKNOWN');
  assert.equal(ex.orders.length, before + 1, 'Binance did execute it');
  eng = mkEngine(h3, ex); // process restart: fresh engine, state only from Postgres
  clock += 30_000;
  r = await step('8b restart: reconcile before anything else', eng, ex, h3);
  assert(r.notes.some((n) => /reconciled .* FILLED/.test(n)), 'outcome taken from Binance');
  assert.equal(ex.orders.length, before + 1, 'no duplicate order');
  assert.equal(r.flows.length, 0, 'the deposit was already counted; the fill is not a deposit');

  // 9. request provably never sent: the connection was refused, so the request never left the process
  clock += 60_000;
  ex.deposit('USDT', 10);
  ex.refuseNextConnection = true;
  r = await step('9 deposit 10 USDT, connection refused (request never sent)', eng, ex, h3);
  assert.equal(r.orders[0].status, 'UNKNOWN');
  const lostOrder = r.orders[0].clientOrderId;
  assert(!ex.orders.some((order) => order.clientOrderId === lostOrder));
  clock += 20_000;
  r = await step('9b 20 s later: past the signed dispatch deadline → released as never sent, re-planned', eng, ex, h3);
  assert(r.notes.some((n) => n.includes(`order ${lostOrder} released as NOT_SENT`)), 'released on the not-sent evidence');
  assert.equal(r.orders.length, 1);
  assert.equal(r.flows.length, 0);

  // 10. pause / resume
  await setLivePause(pool, 'sim-h3', true, 'verification');
  clock += 60_000;
  ex.deposit('USDT', 15);
  const nOrders = ex.orders.length;
  r = await step('10 paused + 15 USDT deposit', eng, ex, h3);
  assert.equal(r.status, 'PAUSED');
  assert.equal(ex.orders.length, nOrders, 'paused: nothing sent');
  assert.deepEqual(r.flows.map((q) => [q.asset, q.amount]), [['USDT', 15]], 'flows still recorded while paused');
  await setLivePause(pool, 'sim-h3', false, '');
  clock += 60_000;
  r = await step('10b resumed', eng, ex, h3);
  assert.equal(r.orders.length, 1);

  // Accounting.
  const flows = (await pool.query(`SELECT asset, sum(amount) a, sum(value_usdt) v, count(*)::int n FROM live_cash_flows WHERE account_id=$1 GROUP BY 1 ORDER BY 1`, [h3])).rows;
  const fees = (await pool.query(`SELECT COALESCE(sum(commission_usdt),0) f, count(*)::int n FROM live_fills WHERE account_id=$1`, [h3])).rows[0];
  const lastEq = (await pool.query(`SELECT equity_usdt, net_contributions FROM live_equity WHERE account_id=$1 ORDER BY ts DESC LIMIT 1`, [h3])).rows[0];
  console.log('\nH3 cash flows by asset:', flows.map((x) => `${x.asset} ${+Number(x.a).toFixed(8)} (${x.n} flow(s), ${f2(x.v)} USDT)`).join('; '));
  console.log(`H3 equity ${f2(lastEq.equity_usdt)} USDT = net contributions ${f2(lastEq.net_contributions)} + trading P&L ${f2(lastEq.equity_usdt - lastEq.net_contributions)}; fees ${f2(fees.f)} USDT over ${fees.n} fills`);
  assert.deepEqual(Object.fromEntries(flows.map((x) => [x.asset, +Number(x.a).toFixed(8)])), { BTC: 0.0005, USDC: 30, USDT: 4 + 20 + 40 + 25 + 10 + 15 });
  assert(flows.every((x) => x.n === (x.asset === 'USDT' ? 6 : 1)), 'each deposit recorded exactly once');
  const unvalued = (await pool.query(`SELECT count(*)::int n FROM live_fills WHERE commission_usdt IS NULL`)).rows[0].n;
  assert.equal(unvalued, 0, 'every fee valued in USDT (incl. the BTCUSDC conversion fee)');

  // H2 account (separate simulated Binance account): target cash.
  await disableLiveAccount(pool, 'sim-h3');
  const ex2 = new SimExchange();
  ex2.now = () => clock;
  const h2 = await createLiveAccount(pool, { name: 'sim-h2', environment: 'sim', strategyId: 'trend_sma100d@1' });
  await activateLiveAccount(pool, 'sim-h2', ACTIVATION_PHRASE('sim-h2', 'sim'), 'verification scenario');
  const e2 = mkEngine(h2, ex2);
  const setP2 = () => {
    const btc = closeAt(clock);
    ex2.setBook('BTCUSDT', btc, 1);
    ex2.setBook('USDCUSDT', 0.9999, 1);
    ex2.setBook('BTCUSDC', btc, 2);
  };
  clock += 60_000;
  setP2();
  ex2.deposit('USDT', 50);
  r = await e2.cycle('scenario');
  console.log(`\n[H2 USDT top-up] target ${r.target!.share} (${r.target!.reason}); orders ${r.orders.length}; waiting for: ${r.waitingFor}`);
  assert.equal(r.target!.share, 0);
  assert.equal(r.orders.length, 0, 'H2 target is cash: the USDT top-up stays USDT');
  clock += 60_000;
  setP2();
  ex2.deposit('BTC', 0.001);
  r = await e2.cycle('scenario');
  console.log(`[H2 BTC deposit] planned ${r.plan!.legs.map((l) => `${l.side} ${l.quantity} ${l.symbol}`).join(', ')}; orders ${r.orders.map((o) => o.status).join(', ')}`);
  assert.equal(r.orders[0].status, 'FILLED');
  assert.equal(r.plan!.legs[0].side, 'SELL', 'H2 cash target: deposited BTC is sold to USDT');

  // 11. request lost after it was sent (timeout): nonacceptance cannot be shown, so the account stays blocked.
  clock += 60_000;
  setP2();
  ex2.deposit('BTC', 0.001);
  ex2.dropNextRequest = true;
  r = await e2.cycle('scenario');
  assert.equal(r.orders[0].status, 'UNKNOWN');
  const timedOut = r.orders[0].clientOrderId;
  for (let k = 0; k < 15; k++) {
    clock += 60_000;
    setP2();
    r = await e2.cycle('scenario');
    assert.equal(r.status, 'WAITING');
    assert.equal(r.orders.length, 0);
  }
  console.log(`[11 timeout, 15 min later] ${r.status}: ${r.waitingFor}`);
  const why = await explainLiveOrder(pool, 'sim-h2', timedOut);
  assert.equal(why.released, false);
  console.log(why.text);

  console.log('\nLIVE SCENARIO OK');
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
