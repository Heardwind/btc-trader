import { Pool } from 'pg';
import { config } from '../config';
import { migrate } from '../db/migrate';
import { FEEDS, syncFeed } from '../market/history';

// History start: Coinbase USDT-USD and Binance premium-index history are both available from here.
export const HISTORY_START = Date.UTC(2022, 0, 1);

async function main() {
  const pool = new Pool({ connectionString: config.databaseUrl });
  await migrate(pool);
  for (const f of FEEDS) {
    const n = await syncFeed(pool, f, HISTORY_START, 2, true);
    console.log(`done ${f.venue}:${f.symbol} upserted ${n}`);
  }
  const r = await pool.query(`SELECT venue, symbol, count(*)::int n, min(open_time) first, max(open_time) last FROM candles GROUP BY 1,2 ORDER BY 1,2`);
  console.table(r.rows);
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
