/**
 * End-to-end futures SHORT through the real FuturesEngineService (decision → sizing → simulated fill → funding →
 * close → balance) and the futures reporting API, in a scratch database. Only market inputs are scripted:
 * perp/premium/mark candles, the order book, the mark price and the funding settlements.
 *
 *   F2 sees an extreme 24h premium that lost momentum → SHORT at a book of 52,000 (1× and 2× long/short accounts).
 *   Funding settles 3 times while short (+0.010%, −0.005% with no published mark, +0.020%), plus one settlement
 *   before the entry and one after the exit that must NOT apply. 72 h later F2 closes at a book of 49,000.
 *   Final wallet must equal 90 − entry fee − exit fee + price P&L + funding, to the cent and in the API.
 *
 * Run:  docker compose exec db psql -U trader -c "CREATE DATABASE trader_verify_fut"
 *       cd server && DATABASE_URL=postgres://trader:trader@localhost:5434/trader_verify_fut node --env-file=../.env dist/verify/futures-short-scenario.js
 * With SERVE_PORT=3002 it then serves the dashboard on that port until stopped.
 */
import 'reflect-metadata';
import assert from 'assert';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';
import { ApiController } from '../api/api.controller';
import { ReportingService } from '../api/reporting.service';
import { upsertCandles } from '../db/candles';
import { DbService } from '../db/db.service';
import { EngineService } from '../engine/engine.service';
import { FuturesController, FuturesReportingService } from '../futures/futures.controller';
import { FuturesEngineService } from '../futures/futures-engine.service';
import { FuturesMarketService } from '../futures/futures-market.service';
import { RULES_2026_12_03 } from '../futures/rules';
import { F2 } from '../futures/strategies';
import { Book, PremiumIndex } from '../market/clients';
import { MarketDataService } from '../market/market-data.service';
import { Bar, HOUR_MS } from '../strategy/types';

class ScriptedFuturesMarket extends FuturesMarketService {
  clock = () => Date.now();
  mid = 52_000;
  setMid(mid: number) {
    this.mid = mid;
    this.book = { bids: [[mid - 0.5, 2]], asks: [[mid + 0.5, 2]], ts: this.clock() };
    this.premium = { markPrice: mid, indexPrice: mid, lastFundingRate: 0.0001, nextFundingTime: 0, time: this.clock() };
  }
  override now() {
    return this.clock();
  }
  override async freshBook(): Promise<Book> {
    this.book = { ...this.book!, ts: this.clock() + 250 };
    return this.book;
  }
  override async freshPremium(): Promise<PremiumIndex> {
    return { ...this.premium!, time: this.clock() + 250 };
  }
  override async refreshRules() {
    this.rules = RULES_2026_12_03;
    this.rulesAt = this.clock();
    await this.db.pool.query(`INSERT INTO futures_rule_snapshots (symbol, fetched_at, mark_price, mark_time, rules, raw) VALUES ('BTCUSDT', now(), $1, now(), $2, '{"scripted":true}')`, [this.mid, JSON.stringify(this.rules)]);
  }
  override async syncFunding() {
    return 0;
  }
  override async start() {}
}

async function main() {
  assert(process.env.DATABASE_URL?.includes('verify'), 'refusing to run outside a *verify* database');
  const db = new DbService();
  await db.pool.query(`TRUNCATE futures_funding, futures_fills, futures_positions, futures_decisions, futures_equity, futures_accounts, futures_rule_snapshots, funding_rates, candles RESTART IDENTITY CASCADE`).catch(() => undefined);
  await db.init();
  const fm = new ScriptedFuturesMarket(db);
  const fe = new FuturesEngineService(db, fm);
  await fe.seed();
  await fm.refreshRules();

  // Timeline: the signal bar closes at E (decision at E + 31 s); 72 h later the exit; the last bar closed 1 h ago.
  const nowH = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
  const E = nowH - 80 * HOUR_MS; // close of the signal bar
  const N = F2.lookbackHours + 80;
  const t0 = E - F2.lookbackHours * HOUR_MS; // first bar open
  const perp: Bar[] = [];
  const prem: Bar[] = [];
  const mark: Bar[] = [];
  for (let i = 0; i < N; i++) {
    const open = t0 + i * HOUR_MS;
    const sig = open === E - HOUR_MS;
    const after = open >= E;
    const close = after ? 52_000 - ((open - E) / HOUR_MS) * 40 : sig ? 51_900 : 52_000;
    perp.push({ openTime: open, open: i ? perp[i - 1].close : close, high: close + 10, low: close - 10, close, volume: 10, quoteVolume: 10 * close, takerBuyBase: 5 });
    mark.push({ openTime: open, open: close + 2, high: close + 12, low: close - 8, close: close + 1, volume: null, quoteVolume: null, takerBuyBase: null });
    const p = open >= E - 24 * HOUR_MS && open < E ? 0.002 : 0.0001 * Math.sin(i / 7);
    prem.push({ openTime: open, open: p, high: p, low: p, close: p, volume: null, quoteVolume: null, takerBuyBase: null });
  }
  for (let k = 0; k < N; k += 1000) {
    await upsertCandles(db.pool, 'binance_um', 'BTCUSDT', perp.slice(k, k + 1000));
    await upsertCandles(db.pool, 'binance_um_mark', 'BTCUSDT', mark.slice(k, k + 1000) as never);
    await upsertCandles(db.pool, 'binance_um_premium', 'BTCUSDT', prem.slice(k, k + 1000) as never);
  }

  const all = (await fe.accounts()).filter((a) => a.strategy_id === F2.id && a.sides === 'long_short');
  assert.equal(all.length, 6, 'F2 long/short accounts: 1× and 2× at 20, 50 and 90 USDT');
  // Expected short size at a 52,000 book (0.001 BTC = 52 USDT ≥ 50 minimum). 0 = skipped for the exchange
  // minimum: the smallest valid order exceeds cap × capital, and leverage is never raised to fit it.
  const EXPECT: Record<number, Record<number, number>> = { 90: { 1: 0.001, 2: 0.003 }, 50: { 1: 0, 2: 0.001 }, 20: { 1: 0, 2: 0 } };
  const accounts = all.filter((a) => EXPECT[a.starting_capital][a.cap] > 0);
  const skipped = all.filter((a) => EXPECT[a.starting_capital][a.cap] === 0);
  const step = async (barOpen: number, mid: number) => {
    const at = barOpen + HOUR_MS + 31_000;
    fe.now = () => at;
    fm.clock = () => at;
    fm.setMid(mid);
    for (const a of all) await fe.decide((await fe.accounts()).find((x) => x.id === a.id)!, barOpen);
  };

  // 1. Signal bar → SHORT at ~52,000.
  await step(E - HOUR_MS, 52_000);
  const entry = new Map<number, any>();
  for (const a of accounts) {
    const p = await fe.openPosition(a.id);
    assert(p && p.side === 'SHORT', `${a.name}: short opened`);
    entry.set(a.id, p);
  }
  const entryTime = new Date(entry.get(accounts[0].id).entry_time).getTime();
  // 2. Funding: one before the entry (must not apply), three while short, one after the exit (must not apply).
  const settle = [
    { t: E - 8 * HOUR_MS, rate: 0.0003, mark: 52_000 },
    { t: E + 7 * HOUR_MS, rate: 0.0001, mark: 51_800 },
    { t: E + 15 * HOUR_MS, rate: -0.00005, mark: null },
    { t: E + 23 * HOUR_MS, rate: 0.0002, mark: 51_000 },
    { t: E + 75 * HOUR_MS, rate: 0.0005, mark: 49_000 },
  ];
  for (const f of settle) await db.pool.query(`INSERT INTO funding_rates (symbol, funding_time, funding_rate, mark_price) VALUES ('BTCUSDT',$1,$2,$3)`, [new Date(f.t), f.rate, f.mark]);
  // 3. Hours while short: F2 holds; funding applied as the engine's monitor would.
  for (let h = E; h < E + 71 * HOUR_MS; h += HOUR_MS) await step(h, 52_000 - ((h - E) / HOUR_MS) * 40);
  await fe.applyFunding();
  // 4. 72 h after the entry fill → close at ~49,000.
  await step(E + 71 * HOUR_MS, 49_000);
  await fe.applyFunding(); // the post-exit settlement exists already; it must not touch the closed position

  console.log('\n=== futures SHORT, end to end ===');
  for (const a of accounts) {
    const acc = (await fe.accounts()).find((x) => x.id === a.id)!;
    const pos = (await db.pool.query(`SELECT * FROM futures_positions WHERE account_id=$1`, [a.id])).rows;
    const fills = (await db.pool.query(`SELECT side, reduce_only, qty, price, notional, fee, client_order_id FROM futures_fills WHERE account_id=$1 ORDER BY id`, [a.id])).rows;
    const fund = (await db.pool.query(`SELECT funding_time, rate, mark_price, amount FROM futures_funding WHERE account_id=$1 ORDER BY funding_time`, [a.id])).rows;
    const dec = (await db.pool.query(`SELECT bar_open_time, action, reason FROM futures_decisions WHERE account_id=$1 AND action <> 'HOLD' ORDER BY bar_open_time`, [a.id])).rows;
    console.log(`\n--- ${acc.name} ---`);
    for (const d of dec) console.log(`  ${new Date(d.bar_open_time).toISOString().slice(0, 16)} ${d.action}: ${d.reason}`);
    console.table(fills.map((f) => ({ ...f, price: f.price.toFixed(2), notional: f.notional.toFixed(4), fee: f.fee.toFixed(6) })));
    console.table(fund.map((f) => ({ time: new Date(f.funding_time).toISOString().slice(0, 16), rate: f.rate, mark: f.mark_price, amount: f.amount.toFixed(6) })));
    assert.equal(pos.length, 1);
    const p = pos[0];
    assert.equal(p.status, 'CLOSED');
    const expectQty = EXPECT[a.starting_capital][a.cap];
    assert.equal(p.qty, expectQty, `qty ${expectQty} at ${a.cap}× (no rounding up)`);
    assert(Math.abs(p.entry_price - (52_000 - 0.5) * (1 - 1e-4)) < 1e-6, 'short sold at the bid − 1 bp');
    assert(Math.abs(p.exit_price - (49_000 + 0.5) * (1 + 1e-4)) < 1e-6, 'short bought back at the ask + 1 bp');
    assert.equal(fills.length, 2);
    assert(fills[0].side === 'SELL' && !fills[0].reduce_only && fills[1].side === 'BUY' && fills[1].reduce_only);
    assert(Math.abs(p.margin - (p.qty * p.entry_price) / a.cap) < 1e-9, 'isolated margin = notional / leverage');
    // Funding: exactly the three settlements inside (entry, exit); the −0.005% one uses the mark-candle open.
    assert.equal(fund.length, 3, 'only settlements while the short was open');
    const expFund = -(-1) * p.qty * 51_800 * 0.0001 + p.qty * (52_000 - 15 * 40 + 2) * -0.00005 + p.qty * 51_000 * 0.0002;
    assert(Math.abs(p.funding - expFund) < 1e-9, `funding ${p.funding} vs ${expFund}`);
    const price = p.qty * (p.entry_price - p.exit_price);
    const fees = p.qty * p.entry_price * 0.0005 + p.qty * p.exit_price * 0.0005;
    assert(Math.abs(p.price_pnl - price) < 1e-9);
    assert(Math.abs(p.realized_pnl - (price - fees + expFund)) < 1e-9, 'realized = price P&L − fees + funding');
    assert(Math.abs(acc.wallet - (a.starting_capital + price - fees + expFund)) < 1e-9, 'final balance');
    console.log({ account: acc.name, qty: p.qty, entry: p.entry_price, exit: p.exit_price, margin: p.margin, pricePnl: price, fees, funding: expFund, realized: p.realized_pnl, finalBalance: acc.wallet, holdHours: (new Date(p.exit_time).getTime() - entryTime) / HOUR_MS });
  }

  // Reporting API view of the same accounts.
  const rep = new FuturesReportingService(db, fe, fm);
  const paper = await rep.paper();
  for (const a of accounts) {
    const v = paper.accounts.find((x) => x.id === a.id)!;
    const acc = (await fe.accounts()).find((x) => x.id === a.id)!;
    assert(v.position === null && Math.abs(v.equity! - acc.wallet) < 1e-9 && Math.abs(v.shortRealized - (acc.wallet - a.starting_capital)) < 1e-9, 'API equity = balance; short realized = net P&L');
    assert.equal(v.entries, 1, `${a.name}: one entry in the API`);
  }

  // Accounts too small for the same short: skipped (exchange minimum), never traded, balance untouched.
  console.log('\n=== same short signal, accounts too small for the exchange minimum ===');
  for (const a of skipped) {
    const acc = (await fe.accounts()).find((x) => x.id === a.id)!;
    const v = paper.accounts.find((x) => x.id === a.id)!;
    const n = (await db.pool.query(`SELECT count(*)::int n FROM futures_positions WHERE account_id=$1`, [a.id])).rows[0].n;
    const d = (await db.pool.query(`SELECT action, reason, sizing FROM futures_decisions WHERE account_id=$1 AND sizing IS NOT NULL ORDER BY bar_open_time LIMIT 1`, [a.id])).rows[0];
    assert.equal(n, 0, `${a.name}: no position`);
    assert.equal(acc.wallet, a.starting_capital, `${a.name}: balance unchanged`);
    assert.equal(d.action, 'SKIP', `${a.name}: decision recorded as SKIP`);
    assert.equal(d.sizing.skipKind, 'minimum', `${a.name}: skipped for the exchange minimum`);
    assert.equal(d.sizing.leverage, a.cap, `${a.name}: leverage not raised`);
    assert(v.eligibleSignals >= 1 && v.entries === 0 && v.skippedMinimum >= 1 && v.skippedMargin === 0 && v.equity === a.starting_capital, `${a.name}: API counters`);
    console.log({ account: acc.name, balance: acc.wallet, eligibleSignals: v.eligibleSignals, entries: v.entries, skippedMinimum: v.skippedMinimum, reason: d.sizing.reason });
  }
  console.log('\nALL FUTURES SHORT CHECKS PASSED');

  const port = Number(process.env.SERVE_PORT ?? 0);
  if (!port) return db.pool.end();
  fm.clock = () => Date.now();
  fe.now = () => Date.now();
  fm.setMid(49_000);
  const market = new MarketDataService(db);
  const engine = new EngineService(db, market);
  @Module({
    imports: [ServeStaticModule.forRoot({ rootPath: join(__dirname, '..', '..', '..', 'web', 'dist'), exclude: ['/api/{*path}'] })],
    controllers: [ApiController, FuturesController],
    providers: [
      { provide: DbService, useValue: db },
      { provide: MarketDataService, useValue: market },
      { provide: EngineService, useValue: engine },
      { provide: ReportingService, useValue: new ReportingService(db, engine, market) },
      { provide: FuturesMarketService, useValue: fm },
      { provide: FuturesEngineService, useValue: fe },
      { provide: FuturesReportingService, useValue: rep },
    ],
  })
  class ScenarioModule {}
  const app = await NestFactory.create(ScenarioModule, { logger: ['error', 'warn'] });
  await app.listen(port);
  setInterval(() => fm.setMid(49_000), 5_000);
  console.log(`futures scenario dashboard on http://localhost:${port}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
