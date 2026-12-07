/**
 * Replays the real paper-bot outage of 2026-12-03 15:00 → 2026-12-07 08:23 UTC through the REAL engine decision and
 * execution path, in a scratch database, with the real Binance BTCUSDT 1h candles copied from the main database.
 * Only the clock and the order book are scripted (book mid = the latest close).
 *
 * Checks (docs/RESEARCH.md §21, defect D1):
 *   1. every undecided bar in the outage is recorded as MISSED, exactly once (also after a second restart);
 *   2. at the first on-time bar after the restart, H2 and H3 evaluate the missed 2026-12-07 00:00 daily close once,
 *      at the current price: H2 stays in cash (close < 100-day SMA), H3 rebalances to its target;
 *   3. the next hour does not repeat the catch-up, and no stale trade is replayed at an old price.
 *
 * Run: docker compose exec db psql -U trader -c "CREATE DATABASE trader_verify_catchup"
 *      cd server && DATABASE_URL=postgres://trader:trader@localhost:5434/trader_verify_catchup \
 *        SOURCE_DATABASE_URL=postgres://trader:trader@localhost:5434/trader node dist/verify/daily-catchup-scenario.js
 */
import 'reflect-metadata';
import assert from 'assert';
import { Pool } from 'pg';
import { loadCandles, upsertCandles } from '../db/candles';
import { DbService } from '../db/db.service';
import { EngineService } from '../engine/engine.service';
import { Book } from '../market/clients';
import { MarketDataService } from '../market/market-data.service';
import { HOUR_MS } from '../strategy/types';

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
  override spreadBps() {
    return 0.1;
  }
  override async start() {}
  override stop() {}
}

const T = (s: string) => Date.parse(s);

async function main() {
  assert(process.env.DATABASE_URL?.includes('verify'), 'refusing to run outside a *verify* database');
  const src = new Pool({ connectionString: process.env.SOURCE_DATABASE_URL ?? 'postgres://trader:trader@localhost:5434/trader' });
  const db = new DbService();
  await db.pool.query(`TRUNCATE lots, ladder_state, fills, orders, decisions, equity_snapshots, balances, portfolios, system_events, candles RESTART IDENTITY CASCADE`).catch(() => undefined);
  await db.init();
  const bars = await loadCandles(src, 'binance', 'BTCUSDT', T('2026-07-01T00:00Z'), T('2026-12-07T09:00Z'));
  await src.end();
  for (let i = 0; i < bars.length; i += 500) await upsertCandles(db.pool, 'binance', 'BTCUSDT', bars.slice(i, i + 500));
  const close = new Map(bars.map((b) => [b.openTime, b.close]));

  const started = new Date('2026-12-03T13:56:49Z');
  await db.pool.query(`UPDATE portfolios SET started_at=$1, status=CASE WHEN strategy_id IN ('trend_sma100d@1','voltarget_50@1') THEN 'testing' ELSE 'archived' END`, [started]);
  const market = new ScriptedMarket(db);
  const run = async (engine: EngineService, at: number) => {
    engine.now = () => at;
    market.clock = () => at + 300;
    market.setMid(close.get(Math.floor(at / HOUR_MS) * HOUR_MS - HOUR_MS)!);
    await engine.tick();
  };

  // Before the outage: the engine decides the 13:00 and 14:00 bars on time.
  let engine = new EngineService(db, market);
  await (engine as unknown as { reconcileOnBoot(): Promise<void> }).reconcileOnBoot();
  await run(engine, T('2026-12-03T14:00:33Z'));
  await run(engine, T('2026-12-03T15:00:31Z'));

  // Outage; restart at 08:23:41 (the time the real engine came back).
  engine = new EngineService(db, market);
  await (engine as unknown as { reconcileOnBoot(): Promise<void> }).reconcileOnBoot();
  await run(engine, T('2026-12-07T08:23:41Z')); // 07:00 bar is 23 min old → MISSED; 15:00..06:00 → MISSED interval
  await run(engine, T('2026-12-07T09:00:31Z')); // 08:00 bar on time → catch-up for the 12-07 00:00 daily close
  await run(engine, T('2026-12-07T10:00:31Z')); // no repeat (the 09:00 bar is not in the copied data, so the engine keeps waiting for it)

  // A second restart must not create duplicate MISSED rows.
  engine = new EngineService(db, market);
  await (engine as unknown as { reconcileOnBoot(): Promise<void> }).reconcileOnBoot();

  const ps = (await engine.portfolios()).filter((p) => p.status === 'testing');
  for (const p of ps) {
    const rows = (await db.pool.query(`SELECT bar_open_time, action, reason, inputs->>'catchUpFor' cu FROM decisions WHERE portfolio_id=$1 ORDER BY bar_open_time`, [p.id])).rows;
    const missed = rows.filter((r) => r.action === 'MISSED');
    const bal = await engine.balance(p.id);
    const mid = close.get(T('2026-12-07T08:00Z'))!;
    const share = (bal.btc * mid) / (bal.usdt + bal.btc * mid);
    console.log(`\n=== ${p.name} (${p.strategy_id}) ===`);
    for (const r of rows.filter((x) => x.action !== 'MISSED' || x === missed[0] || x === missed[missed.length - 1])) {
      console.log(`  ${new Date(r.bar_open_time).toISOString().slice(0, 16)}  ${r.action.padEnd(9)} ${r.cu ? '[catch-up] ' : ''}${r.reason.slice(0, 230)}`);
    }
    console.log(`  MISSED rows: ${missed.length}; balance ${bal.usdt.toFixed(2)} USDT + ${bal.btc.toFixed(8)} BTC; BTC share at ${mid}: ${(share * 100).toFixed(1)}%`);

    // 1. One MISSED row per undecided bar: 15:00 12-03 .. 07:00 12-07 = 89 bars, no duplicates.
    assert.equal(missed.length, 89, 'every bar of the outage recorded once as MISSED');
    assert.equal(new Set(rows.map((r) => String(r.bar_open_time))).size, rows.length, 'one decision row per bar');
    // 2./3. Exactly one catch-up, on the 08:00 bar, for the 12-07 00:00 close (bar 12-06 23:00).
    const cu = rows.filter((r) => r.cu);
    assert.equal(cu.length, 1, 'catch-up evaluated exactly once');
    assert.equal(new Date(cu[0].bar_open_time).toISOString(), '2026-12-07T08:00:00.000Z');
    assert.equal(cu[0].cu, '2026-12-06T23:00:00.000Z');
    const fills = (await db.pool.query(`SELECT side, qty, price FROM fills WHERE portfolio_id=$1`, [p.id])).rows;
    if (p.strategy_id === 'trend_sma100d@1') {
      assert.equal(cu[0].action, 'STAY_CASH');
      assert.equal(fills.length, 0, 'H2 stays in cash');
    } else {
      assert.equal(cu[0].action, 'BUY');
      assert.equal(fills.length, 1, 'H3 one rebalance');
      assert(fills[0].price >= mid + 0.5 && fills[0].price <= (mid + 0.5) * 1.0002, 'filled at the current ask (+ modeled slippage), not at an old close');
      assert(share > 0.6 && share < 0.7, `H3 BTC share ≈ its 12-07 target (64.7 %), got ${share}`);
    }
  }
  await db.pool.end();
  console.log('\nDAILY CATCH-UP SCENARIO OK');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
