import { Pool } from 'pg';
import { lastCandleTime, upsertCandles, Venue } from '../db/candles';
import { HOUR_MS } from '../strategy/types';
import { binanceKlines, binancePremiumKlines, coinbaseCandles, floorHour } from './clients';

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
];

/**
 * Bring a feed up to date with CLOSED hourly bars only. Resumes from the last stored bar
 * (re-fetching the last `overlapHours` so late revisions are captured).
 */
export async function syncFeed(pool: Pool, f: FeedSpec, defaultStart: number, overlapHours = 2, log = false): Promise<number> {
  const last = await lastCandleTime(pool, f.venue, f.symbol);
  let from = last !== null ? last - overlapHours * HOUR_MS : defaultStart;
  const lastClosedOpen = floorHour(Date.now()) - HOUR_MS; // open time of the most recent closed bar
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
