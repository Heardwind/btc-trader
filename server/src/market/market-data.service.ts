import { Injectable, Logger } from '@nestjs/common';
import { config } from '../config';
import { DbService } from '../db/db.service';
import { Bar, HOUR_MS } from '../strategy/types';
import { binanceDepth, binanceKlines, binancePremiumKlines, Book, coinbaseCandles, floorHour } from './clients';
import { FEEDS, syncFeed } from './history';

export interface FeedHealth {
  key: string;
  lastOkAt: number | null; // last successful poll
  lastBarOpen: number | null; // newest closed bar stored
  stale: boolean;
  error: string | null;
}

/**
 * Owns all live market data. Everything is public REST; no credentials.
 *  - Binance order book (top 100 levels) every 3s: spread, mark price, executable-price estimate.
 *  - Closed 1h candles for all feeds every 20s (upserted, revisions captured, gaps backfilled).
 *  - Forming (in-progress) bars, used only for the dashboard's provisional "if the hour closed now" view.
 */
@Injectable()
export class MarketDataService {
  private readonly log = new Logger(MarketDataService.name);
  book: Book | null = null;
  bookError: string | null = null;
  forming: { binance: Bar | null; coinbase: Bar | null; premium: Bar | null; usdtUsd: Bar | null } = { binance: null, coinbase: null, premium: null, usdtUsd: null };
  formingAt: number | null = null;
  private feedHealth = new Map<string, FeedHealth>();
  private lastBookSample = 0;
  private wasBookStale = false;
  private timers: NodeJS.Timeout[] = [];
  private syncing = false;

  constructor(private readonly db: DbService) {}

  async start(): Promise<void> {
    // Backfill enough history for every strategy (incl. 30-day premium percentile) before trading.
    await this.syncCandles(Date.now() - 45 * 24 * HOUR_MS);
    await this.pollBook();
    await this.pollForming();
    this.timers.push(setInterval(() => void this.pollBook(), 3_000));
    this.timers.push(setInterval(() => void this.syncCandles(), 20_000));
    this.timers.push(setInterval(() => void this.pollForming(), 15_000));
  }

  stop() {
    this.timers.forEach(clearInterval);
  }

  bookAgeMs(): number | null {
    return this.book ? Date.now() - this.book.ts : null;
  }

  isBookStale(): boolean {
    const age = this.bookAgeMs();
    return age === null || age > config.risk.maxBookAgeMs;
  }

  mid(): number | null {
    if (!this.book?.bids.length || !this.book.asks.length) return null;
    return (this.book.bids[0][0] + this.book.asks[0][0]) / 2;
  }

  spreadBps(): number | null {
    const m = this.mid();
    if (!m || !this.book) return null;
    return ((this.book.asks[0][0] - this.book.bids[0][0]) / m) * 1e4;
  }

  health(): FeedHealth[] {
    const book: FeedHealth = {
      key: 'binance:book',
      lastOkAt: this.book?.ts ?? null,
      lastBarOpen: null,
      stale: this.isBookStale(),
      error: this.bookError,
    };
    return [book, ...this.feedHealth.values()];
  }

  /** Fresh order book fetched AFTER a decision; used to price simulated fills. */
  async freshBook(): Promise<Book> {
    const b = await binanceDepth('BTCUSDT', 100);
    this.book = b;
    return b;
  }

  private async pollBook() {
    try {
      this.book = await binanceDepth('BTCUSDT', 100);
      this.bookError = null;
      if (this.wasBookStale) {
        this.wasBookStale = false;
        await this.db.event('info', 'feed_recovered', 'Binance order book feed recovered');
      }
      if (Date.now() - this.lastBookSample >= 60_000) {
        this.lastBookSample = Date.now();
        const [b, a] = [this.book.bids[0], this.book.asks[0]];
        await this.db.pool.query(
          `INSERT INTO book_snapshots (venue, symbol, ts, bid, ask, bid_qty, ask_qty) VALUES ('binance','BTCUSDT',$1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
          [new Date(this.book.ts), b[0], a[0], b[1], a[1]],
        );
      }
    } catch (e) {
      this.bookError = (e as Error).message;
      if (this.isBookStale() && !this.wasBookStale) {
        this.wasBookStale = true;
        this.log.warn(`order book stale: ${this.bookError}`);
        await this.db.event('warn', 'feed_stale', `Binance order book stale: ${this.bookError}`).catch(() => undefined);
      }
    }
  }

  async syncCandles(defaultStart = Date.now() - 45 * 24 * HOUR_MS): Promise<void> {
    if (this.syncing) return;
    this.syncing = true;
    try {
      for (const f of FEEDS) {
        const key = `${f.venue}:${f.symbol}`;
        const h = this.feedHealth.get(key) ?? { key, lastOkAt: null, lastBarOpen: null, stale: true, error: null };
        try {
          await syncFeed(this.db.pool, f, defaultStart, 3);
          const r = await this.db.pool.query(`SELECT max(open_time) t FROM candles WHERE venue=$1 AND symbol=$2`, [f.venue, f.symbol]);
          h.lastBarOpen = r.rows[0].t ? new Date(r.rows[0].t).getTime() : null;
          h.lastOkAt = Date.now();
          h.error = null;
          await this.checkGaps(f.venue, f.symbol);
        } catch (e) {
          h.error = (e as Error).message;
          this.log.warn(`sync ${key} failed: ${h.error}`);
        }
        const expected = floorHour(Date.now()) - HOUR_MS;
        // Stale = newest closed bar is missing more than 5 minutes after the hour closed.
        h.stale = h.lastBarOpen === null || (h.lastBarOpen < expected && Date.now() - (expected + HOUR_MS) > 5 * 60_000);
        this.feedHealth.set(key, h);
      }
    } finally {
      this.syncing = false;
    }
  }

  private reportedGaps = new Set<string>();
  private async checkGaps(venue: string, symbol: string) {
    const r = await this.db.pool.query(
      `SELECT open_time, lag(open_time) OVER (ORDER BY open_time) prev FROM candles
       WHERE venue=$1 AND symbol=$2 AND open_time > now() - interval '72 hours'`,
      [venue, symbol],
    );
    for (const row of r.rows) {
      if (!row.prev) continue;
      const gapH = (new Date(row.open_time).getTime() - new Date(row.prev).getTime()) / HOUR_MS;
      const k = `${venue}:${symbol}:${row.prev.toISOString()}`;
      if (gapH > 1 && !this.reportedGaps.has(k)) {
        this.reportedGaps.add(k);
        await this.db.event('warn', 'feed_gap', `${venue} ${symbol}: ${gapH - 1} hourly bar(s) missing after ${row.prev.toISOString()}`, { venue, symbol, after: row.prev, missing: gapH - 1 });
      }
    }
  }

  private async pollForming() {
    const cur = floorHour(Date.now());
    const pick = (bars: Bar[]) => bars.find((b) => b.openTime === cur) ?? null;
    const [bn, cb, pr, ut] = await Promise.allSettled([
      binanceKlines('BTCUSDT', cur, 1),
      coinbaseCandles('BTC-USD', cur, cur),
      binancePremiumKlines('BTCUSDT', cur, 1),
      coinbaseCandles('USDT-USD', cur, cur),
    ]);
    this.forming = {
      binance: bn.status === 'fulfilled' ? pick(bn.value) : null,
      coinbase: cb.status === 'fulfilled' ? pick(cb.value) : null,
      premium: pr.status === 'fulfilled' ? pick(pr.value) : null,
      usdtUsd: ut.status === 'fulfilled' ? pick(ut.value) : null,
    };
    this.formingAt = Date.now();
  }
}
