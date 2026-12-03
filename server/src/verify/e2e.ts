/**
 * End-to-end check of the order path against the LIVE Binance book, in a separate database.
 * Run: DATABASE_URL=postgres://trader:trader@localhost:5434/trader_verify node dist/verify/e2e.js
 */
import assert from 'assert';
import { DbService } from '../db/db.service';
import { EngineService } from '../engine/engine.service';
import { MarketDataService } from '../market/market-data.service';
import { ReportingService } from '../api/reporting.service';

async function main() {
  assert(process.env.DATABASE_URL?.includes('verify'), 'refusing to run outside a *verify* database');
  const db = new DbService();
  await db.pool.query(`TRUNCATE fills, orders, decisions, equity_snapshots, balances, portfolios, system_events RESTART IDENTITY CASCADE`).catch(() => undefined);
  await db.init();
  const market = new MarketDataService(db);
  await market.freshBook();
  const engine = new EngineService(db, market);
  const rep = new ReportingService(db, engine, market);
  const [p] = await engine.portfolios();
  const e = engine as any;
  const barOpen = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;

  // 1. BUY through the real execute path.
  const d1 = await e.record(p, barOpen, 'BUY', 'ENTER', 'verify: forced entry', [], {}, { side: 'BUY', budgetUsdt: 10000, stopPrice: 1 });
  await e.execute(p, d1.id, d1.decidedAt, { side: 'BUY', budgetUsdt: 10000, stopPrice: 1 });
  let bal = await engine.balance(p.id);
  const fill1 = (await db.pool.query(`SELECT * FROM fills WHERE portfolio_id=$1`, [p.id])).rows[0];
  console.log('BUY fill', { qty: fill1.qty, price: fill1.price, bid: fill1.ref_bid, ask: fill1.ref_ask, fee: fill1.fee, feeAsset: fill1.fee_asset, slippageBps: fill1.slippage_bps, latencyMs: fill1.latency_ms });
  assert(fill1.price >= fill1.ref_ask, 'buy must fill at or above the ask');
  assert(bal.usdt >= 0 && bal.usdt < 60, `leftover USDT should be < one step, got ${bal.usdt}`);
  assert(Math.abs(bal.btc - fill1.qty * 0.999) < 1e-12, 'BTC fee deducted from received BTC');

  // 2. Idempotency: replaying the same decision must not trade again.
  await e.execute(p, d1.id, d1.decidedAt, { side: 'BUY', budgetUsdt: 10000, stopPrice: 1 });
  const n = (await db.pool.query(`SELECT count(*)::int n FROM fills WHERE portfolio_id=$1`, [p.id])).rows[0].n;
  assert.equal(n, 1, 'duplicate execute created a second fill');
  const again = await e.record(p, barOpen, 'BUY', 'ENTER', 'dup', [], {}, null);
  assert.equal(again, null, 'second decision for the same bar must be rejected');
  console.log('idempotency OK (1 fill, duplicate decision ignored)');

  // 3. SELL back.
  const d2 = await e.record(p, barOpen + 3_600_000, 'SELL', 'EXIT', 'verify: forced exit', [], {}, { side: 'SELL', qty: bal.btc });
  await e.execute(p, d2.id, d2.decidedAt, { side: 'SELL', qty: Math.floor(bal.btc / 1e-5) * 1e-5 });
  bal = await engine.balance(p.id);
  const fills = (await db.pool.query(`SELECT * FROM fills WHERE portfolio_id=$1 ORDER BY id`, [p.id])).rows;
  console.log('SELL fill', { qty: fills[1].qty, price: fills[1].price, bid: fills[1].ref_bid, feeUsdt: fills[1].fee_usdt });
  assert(fills[1].price <= fills[1].ref_bid, 'sell must fill at or below the bid');
  console.log('after round trip', { usdt: bal.usdt, btcDust: bal.btc, costOfRoundTrip: 10000 - bal.usdt - bal.btc * fills[1].price });

  // 4. Orphan decision (crash between decision and order) is cancelled on restart, never filled.
  const d3 = await e.record(p, barOpen + 2 * 3_600_000, 'BUY', 'ENTER', 'verify: orphan', [], {}, { side: 'BUY', budgetUsdt: 100, stopPrice: 1 });
  await e.reconcileOnBoot();
  const o3 = (await db.pool.query(`SELECT status FROM orders WHERE decision_id=$1`, [d3.id])).rows[0];
  assert.equal(o3.status, 'CANCELLED');
  const mismatches = (await db.pool.query(`SELECT count(*)::int n FROM system_events WHERE kind='reconcile' AND level='error'`)).rows[0].n;
  assert.equal(mismatches, 0, 'ledger mismatch reported');
  console.log('orphan reconciled as CANCELLED; ledger matches fills');

  // 5. Reporting reproduces the ledger.
  const s = await rep.summary(p);
  console.log('summary', { equity: s.equity, netPnl: s.netPnl, closedTrades: s.closedTrades, fees: s.fees, maxDD: s.maxDrawdown });
  assert.equal(s.closedTrades, 1);
  await db.pool.end();
  console.log('E2E OK');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
