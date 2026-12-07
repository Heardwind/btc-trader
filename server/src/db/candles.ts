import { Pool, PoolClient } from 'pg';
import { Bar, HOUR_MS } from '../strategy/types';

export type Venue = 'binance' | 'coinbase' | 'binance_um_premium' | 'binance_um' | 'binance_um_mark';
type Q = Pool | PoolClient;

export interface StoredBar extends Bar {
  trades?: number | null;
}

/** Upsert closed bars. first_seen_at keeps the first time we stored the bar; values may be revised. */
export async function upsertCandles(db: Q, venue: Venue, symbol: string, bars: StoredBar[]): Promise<number> {
  if (!bars.length) return 0;
  const cols = 12;
  const values: unknown[] = [];
  const rows: string[] = [];
  bars.forEach((b, i) => {
    const o = i * cols;
    rows.push(`(${Array.from({ length: cols }, (_, k) => `$${o + k + 1}`).join(',')})`);
    values.push(venue, symbol, new Date(b.openTime), new Date(b.openTime + HOUR_MS), b.open, b.high, b.low, b.close, b.volume, b.quoteVolume, b.takerBuyBase, b.trades ?? null);
  });
  const r = await db.query(
    `INSERT INTO candles (venue, symbol, open_time, close_time, open, high, low, close, volume, quote_volume, taker_buy_base, trades, interval)
     VALUES ${rows.map((x) => x.slice(0, -1) + ",'1h')").join(',')}
     ON CONFLICT (venue, symbol, interval, open_time) DO UPDATE SET
       open=EXCLUDED.open, high=EXCLUDED.high, low=EXCLUDED.low, close=EXCLUDED.close,
       volume=EXCLUDED.volume, quote_volume=EXCLUDED.quote_volume, taker_buy_base=EXCLUDED.taker_buy_base,
       trades=EXCLUDED.trades,
       updated_at = CASE WHEN candles.close IS DISTINCT FROM EXCLUDED.close OR candles.volume IS DISTINCT FROM EXCLUDED.volume
                         THEN now() ELSE candles.updated_at END`,
    values,
  );
  return r.rowCount ?? 0;
}

const rowToBar = (r: any): Bar => ({
  openTime: new Date(r.open_time).getTime(),
  open: r.open,
  high: r.high,
  low: r.low,
  close: r.close,
  volume: r.volume,
  quoteVolume: r.quote_volume,
  takerBuyBase: r.taker_buy_base,
});

export async function loadCandles(db: Q, venue: Venue, symbol: string, from: number, to: number): Promise<Bar[]> {
  const r = await db.query(
    `SELECT * FROM candles WHERE venue=$1 AND symbol=$2 AND interval='1h' AND open_time >= $3 AND open_time < $4 ORDER BY open_time`,
    [venue, symbol, new Date(from), new Date(to)],
  );
  return r.rows.map(rowToBar);
}

export async function lastCandleTime(db: Q, venue: Venue, symbol: string): Promise<number | null> {
  const r = await db.query(`SELECT max(open_time) AS t FROM candles WHERE venue=$1 AND symbol=$2 AND interval='1h'`, [venue, symbol]);
  return r.rows[0].t ? new Date(r.rows[0].t).getTime() : null;
}

export const toMap = (bars: Bar[]) => new Map(bars.map((b) => [b.openTime, b]));
