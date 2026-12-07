import { Pool } from 'pg';
import { config } from '../config';
import { migrate } from '../db/migrate';
import { FEEDS, syncFeed, syncFunding, syncRange } from '../market/history';
import { HOUR_MS } from '../strategy/types';

// History start: Coinbase USDT-USD and Binance premium-index history are both available from here.
export const HISTORY_START = Date.UTC(2022, 0, 1);
// Warm-up for daily strategies (100-day SMA, 200-day in the sensitivity scan): Binance BTCUSDT only.
export const BINANCE_WARMUP_START = Date.UTC(2021, 4, 1);
// Binance spot BTCUSDT only: H5's 360-day Donchian channel plus its 180-day state replay needs ~540 daily closes
// before the dev period starts (docs/RESEARCH.md §16).
export const SPOT_WARMUP_START = Date.UTC(2017, 7, 1); // before the BTCUSDT listing (2017-08-17): fetch from the first bar Binance serves

async function main() {
  const pool = new Pool({ connectionString: config.databaseUrl });
  await migrate(pool);
  // Warm-up back to 2021-05 for Binance spot and the USD-M feeds (perp, mark, premium: futures strategies use
  // 30-day and 90-day look-backs).
  for (const venue of ['binance', 'binance_um_premium'] as const) {
    const first = (await pool.query(`SELECT min(open_time) t FROM candles WHERE venue=$1 AND symbol='BTCUSDT'`, [venue])).rows[0]?.t;
    const start = venue === 'binance' ? SPOT_WARMUP_START : BINANCE_WARMUP_START;
    if (first && new Date(first).getTime() > start) {
      const n = await syncRange(pool, { venue, symbol: 'BTCUSDT' }, start, new Date(first).getTime() - HOUR_MS, true);
      console.log(`warm-up ${venue}:BTCUSDT upserted ${n}`);
    }
  }
  for (const f of FEEDS) {
    const start = f.venue.startsWith('binance_um') ? BINANCE_WARMUP_START : HISTORY_START;
    const n = await syncFeed(pool, f, start, 2, true);
    console.log(`done ${f.venue}:${f.symbol} upserted ${n}`);
  }
  console.log(`funding BTCUSDT upserted ${await syncFunding(pool, 'BTCUSDT', BINANCE_WARMUP_START)}`);
  const r = await pool.query(`SELECT venue, symbol, count(*)::int n, min(open_time) first, max(open_time) last FROM candles GROUP BY 1,2 ORDER BY 1,2`);
  console.table(r.rows);
  console.table((await pool.query(`SELECT symbol, count(*)::int n, min(funding_time) first, max(funding_time) last FROM funding_rates GROUP BY 1`)).rows);
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
