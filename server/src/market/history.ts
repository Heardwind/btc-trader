import { Pool } from 'pg';
import { lastCandleTime, upsertCandles, Venue } from '../db/candles';
import { HOUR_MS } from '../strategy/types';
import { binanceFundingHistory, binanceKlines, binanceMarkKlines, binancePremiumKlines, binanceUmKlines, coinbaseCandles, floorHour } from './clients';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface FeedSpec {
  venue: Venue;
  symbol: string;
}

export const FEEDS: FeedSpec[] = [
  { venue: 'binance', symbol: 'BTCUSDT' },
  { venue: 'coinbase', symbol: 'BTC-USD' },
  { venue: 'coinbase', symbol: 'USDT-USD' },
  { venue: 'binance_um_premium', symbol: 'BTCUSDT' },
  { venue: 'binance_um', symbol: 'BTCUSDT' },
  { venue: 'binance_um_mark', symbol: 'BTCUSDT' },
];

/**
 * Bring a feed up to date with CLOSED hourly bars only. Resumes from the last stored bar
 * (re-fetching the last `overlapHours` so late revisions are captured).
 */
export async function syncFeed(pool: Pool, f: FeedSpec, defaultStart: number, overlapHours = 2, log = false): Promise<number> {
  const last = await lastCandleTime(pool, f.venue, f.symbol);
  const from = last !== null ? last - overlapHours * HOUR_MS : defaultStart;
  return syncRange(pool, f, from, floorHour(Date.now()) - HOUR_MS, log);
}

/** Fetch and upsert closed hourly bars with open times in [from, untilOpen]. Idempotent. */
export async function syncRange(pool: Pool, f: FeedSpec, from: number, untilOpen: number, log = false): Promise<number> {
  const lastClosedOpen = Math.min(untilOpen, floorHour(Date.now()) - HOUR_MS);
  let total = 0;
  while (from <= lastClosedOpen) {
    let bars;
    let step: number;
    if (f.venue === 'binance') {
      bars = await binanceKlines(f.symbol, from, 1000);
      step = 1000;
    } else if (f.venue === 'binance_um_premium') {
      bars = await binancePremiumKlines(f.symbol, from, 1500);
      step = 1500;
    } else if (f.venue === 'binance_um') {
      bars = await binanceUmKlines(f.symbol, from, 1500);
      step = 1500;
    } else if (f.venue === 'binance_um_mark') {
      bars = await binanceMarkKlines(f.symbol, from, 1500);
      step = 1500;
    } else {
      step = 300;
      // Coinbase `end` is inclusive; request exactly `step` bars.
      bars = await coinbaseCandles(f.symbol, from, Math.min(from + (step - 1) * HOUR_MS, lastClosedOpen));
      await sleep(150); // stay well under the public rate limit
    }
    const closed = bars.filter((b) => b.openTime <= lastClosedOpen);
    total += await upsertCandles(pool, f.venue, f.symbol, closed);
    if (log) console.log(`${f.venue}:${f.symbol} ${new Date(from).toISOString()} +${closed.length}`);
    const maxT = bars.length ? Math.max(...bars.map((b) => b.openTime)) : from;
    from = Math.max(from + step * HOUR_MS * (bars.length ? 0 : 1), maxT + HOUR_MS);
  }
  return total;
}

/** Settled funding (actual settlement times), resumed from the last stored row. Idempotent. */
export async function syncFunding(pool: Pool, symbol: string, defaultStart: number, log = false): Promise<number> {
  const r = await pool.query(`SELECT max(funding_time) t FROM funding_rates WHERE symbol=$1`, [symbol]);
  let from = r.rows[0].t ? new Date(r.rows[0].t).getTime() + 1 : defaultStart;
  let total = 0;
  for (;;) {
    const rows = await binanceFundingHistory(symbol, from, 1000);
    if (!rows.length) break;
    for (const x of rows) {
      const q = await pool.query(
        `INSERT INTO funding_rates (symbol, funding_time, funding_rate, mark_price) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [symbol, new Date(x.fundingTime), x.fundingRate, x.markPrice],
      );
      total += q.rowCount ?? 0;
    }
    if (log) console.log(`funding ${symbol} ${new Date(from).toISOString()} +${rows.length}`);
    from = rows[rows.length - 1].fundingTime + 1;
    if (rows.length < 1000) break;
    await sleep(200);
  }
  return total;
}
