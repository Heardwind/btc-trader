/**
 * End-to-end H4 scenario through the REAL engine decision/execution path, Postgres schema and reporting
 * API, in a scratch database. Only the market feed is scripted (a fixed order book and an engine clock
 * that steps through the hours), so the outcome is deterministic:
 *
 *   R = 100,000 (72h high).  close 96,900 -> buy L1.  close 93,900 -> buy L2.
 *   close 96,200 -> L2 reaches its 2% net target and is sold; L1 (target ≈ 99,100) stays open.
 *   Mark 95,800 -> total equity must be USDT + all BTC at mid, i.e. 10,000 + realized + unrealized + dust.
 *
 * Run:  docker compose exec db psql -U trader -c "CREATE DATABASE trader_verify_h4"
 *       cd server && DATABASE_URL=postgres://trader:trader@localhost:5434/trader_verify_h4 node --env-file=../.env dist/verify/ladder-scenario.js
 * With SERVE_PORT=3001 it then serves the dashboard and API on that port until stopped.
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
import { Book } from '../market/clients';
import { MarketDataService } from '../market/market-data.service';
import { HOUR_MS } from '../strategy/types';

/** Scripted market: a 1-USDT-wide book at a chosen mid, timestamped by the engine clock. */
class ScriptedMarket extends MarketDataService {
  clock = () => Date.now();
  setMid(mid: number) {
    this.book = { bids: [[mid - 0.5, 5]], asks: [[mid + 0.5, 5]], ts: this.clock() };
  }
  override async freshBook(): Promise<Book> {
    this.book = { ...this.book!, ts: this.clock() };
    return this.book;
  }
  override bookAgeMs() {
    return this.book ? 0 : null;
  }
  override isBookStale() {
    return false;
  }
  override async start() {}
  override stop() {}
}

async function main() {
  assert(process.env.DATABASE_URL?.includes('verify'), 'refusing to run outside a *verify* database');
  const db = new DbService();
  await db.pool.query(`TRUNCATE lots, ladder_state, fills, orders, decisions, equity_snapshots, balances, portfolios, system_events, candles RESTART IDENTITY CASCADE`).catch(() => undefined);
  await db.init();
  const market = new ScriptedMarket(db);
  const engine = new EngineService(db, market);
  const rep = new ReportingService(db, engine, market);

  // Hours: 80 flat bars at 100,000, then the scenario closes; the last scenario bar closed 1 hour ago.
  const scenario = [96_900, 96_000, 93_900, 94_500, 96_200];
  const lastOpen = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - 2 * HOUR_MS;
  const firstScenarioOpen = lastOpen - (scenario.length - 1) * HOUR_MS;
  const closes = [...Array(80).fill(100_000), ...scenario];
  const t0 = firstScenarioOpen - 80 * HOUR_MS;
  const bars = closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return { openTime: t0 + i * HOUR_MS, open: o, high: Math.max(o, c), low: Math.min(o, c), close: c, volume: 10, quoteVolume: 10 * c, takerBuyBase: 5 };
  });
  await upsertCandles(db.pool, 'binance', 'BTCUSDT', bars);

  const ps = (await engine.portfolios()).filter((p) => p.strategy_id.startsWith('ladder_'));
  assert.equal(ps.length, 2, 'expected the H4-A and H4-B paper portfolios');
  const decide = (engine as unknown as { decide: (p: unknown, barOpen: number) => Promise<void> }).decide.bind(engine);

  for (const b of bars.slice(80)) {
    const at = b.openTime + HOUR_MS + 31_000; // 31 s after the close, like the live engine
    engine.now = () => at;
    market.clock = () => at + 300; // book observed after the decision
    market.setMid(b.close); // the next tradable price ≈ this close
    for (const p of ps) await decide({ ...p, started_at: new Date(t0) }, b.openTime);
  }

  // Mark the remaining lot below its entry so the unrealized loss is visible.
  market.clock = () => Date.now();
  market.setMid(95_800);
  market.forming.binance = { openTime: lastOpen + HOUR_MS, open: 96_200, high: 96_200, low: 95_800, close: 95_800, volume: 1, quoteVolume: 95_800, takerBuyBase: 0.5 };
  market.formingAt = Date.now();

  const ov = await rep.overview();
  for (const p of ps) {
    const lots = (await db.pool.query(`SELECT level, status, entry_price, qty_net, cost_usdt, exit_price, realized_pnl, exit_target_pct FROM lots WHERE portfolio_id=$1 ORDER BY level`, [p.id])).rows;
    const decisions = (await db.pool.query(`SELECT bar_open_time, action, reason FROM decisions WHERE portfolio_id=$1 ORDER BY bar_open_time`, [p.id])).rows;
    const s = ov.portfolios.find((x) => x.id === p.id)!;
    const bal = await engine.balance(p.id);
    console.log(`\n=== ${p.name} (${p.strategy_id}) ===`);
    for (const d of decisions) console.log(`  ${new Date(d.bar_open_time).toISOString().slice(11, 16)}  ${d.action.padEnd(9)} ${d.reason}`);
    console.table(lots.map((l) => ({ level: `L${l.level}`, status: l.status, entry: l.entry_price.toFixed(2), btc: l.qty_net.toFixed(8), cost: l.cost_usdt.toFixed(2), exit: l.exit_price?.toFixed(2) ?? '-', realized: l.realized_pnl?.toFixed(2) ?? '-' })));

    assert.equal(lots.length, 2, 'two lots bought');
    assert(lots[0].entry_price > lots[1].entry_price, 'L1 bought at a higher price than L2');
    assert.equal(lots[0].status, 'OPEN', 'the more expensive L1 lot stays open');
    assert.equal(lots[1].status, 'CLOSED', 'the cheaper L2 lot is sold on the rebound');
    assert(lots[1].realized_pnl / lots[1].cost_usdt >= 0.02 - 1e-9, 'L2 realized ≥ its 2% net target');

    const mid = 95_800;
    const realized = lots[1].realized_pnl;
    const unrealized = lots[0].qty_net * mid - lots[0].cost_usdt;
    const dust = (bal.btc - lots[0].qty_net) * mid;
    const expected = bal.usdt + bal.btc * mid;
    console.log({ usdt: bal.usdt, btc: bal.btc, mid, equity: s.equity, realized, unrealized, dust, lotSummary: s.lots });
    assert(Math.abs(s.equity! - expected) < 1e-6, 'dashboard equity = USDT + all BTC at mid');
    assert(Math.abs(s.equity! - (10_000 + realized + unrealized + dust)) < 1e-6, 'equity = capital + realized + unrealized + dust');
    assert(unrealized < 0 && s.lots!.unrealizedPnl! < 0, 'the open lot\'s loss is visible, not hidden by the realized gain');
    assert.equal(s.lots!.openLots, 1);
    assert.equal(s.lots!.closedLots, 1);

    const st = await rep.state(p.id);
    assert.equal(st.ladder!.lots.length, 1);
    assert.equal(st.ladder!.nextBuy!.level, 2, 'L2 is eligible again (sold on a close above its level)');
    console.log('open lot view', st.ladder!.lots[0], 'next buy', st.ladder!.nextBuy);
  }
  // Ledger: balances = starting capital + fills (the same check the engine runs at boot).
  const led = await db.pool.query(`
    SELECT p.id, b.usdt, b.btc,
      p.starting_capital + COALESCE(SUM(CASE WHEN f.side='BUY' THEN -f.quote_qty ELSE f.quote_qty - f.fee END),0) AS usdt_calc,
      COALESCE(SUM(CASE WHEN f.side='BUY' THEN f.qty - f.fee ELSE -f.qty END),0) AS btc_calc
    FROM portfolios p JOIN balances b ON b.portfolio_id=p.id LEFT JOIN fills f ON f.portfolio_id=p.id GROUP BY p.id, b.usdt, b.btc`);
  for (const x of led.rows) assert(Math.abs(x.usdt - x.usdt_calc) < 1e-6 && Math.abs(x.btc - x.btc_calc) < 1e-10, `ledger mismatch for portfolio ${x.id}`);
  console.log('\nALL SCENARIO CHECKS PASSED');

  const port = Number(process.env.SERVE_PORT ?? 0);
  if (!port) return db.pool.end();
  @Module({
    imports: [ServeStaticModule.forRoot({ rootPath: join(__dirname, '..', '..', '..', 'web', 'dist'), exclude: ['/api/{*path}'] })],
    controllers: [ApiController],
    providers: [
      { provide: DbService, useValue: db },
      { provide: MarketDataService, useValue: market },
      { provide: EngineService, useValue: engine },
      { provide: ReportingService, useValue: rep },
    ],
  })
  class ScenarioModule {}
  const app = await NestFactory.create(ScenarioModule, { logger: ['error', 'warn'] });
  await app.listen(port);
  console.log(`scenario dashboard on http://localhost:${port} (scratch database, scripted book at 95,800)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
