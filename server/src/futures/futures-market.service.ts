import { Injectable, Logger } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { binancePremiumIndex, binanceUmDepth, binanceUmSymbolInfo, Book, PremiumIndex } from '../market/clients';
import { syncFunding } from '../market/history';
import { FuturesRules, parseRules, RULES_2026_12_03 } from './rules';

/**
 * Public USDⓈ-M market data for the futures paper accounts: mark price / funding (premiumIndex), order book,
 * contract rules (exchangeInfo, refreshed every 6 h and stored with a timestamp) and settled funding history.
 * No credentials; nothing here can place an order.
 */
@Injectable()
export class FuturesMarketService {
  private readonly log = new Logger(FuturesMarketService.name);
  premium: PremiumIndex | null = null;
  book: Book | null = null;
  rules: FuturesRules = RULES_2026_12_03;
  rulesAt: number | null = null;
  error: string | null = null;
  private timers: NodeJS.Timeout[] = [];

  constructor(protected readonly db: DbService) {}

  async start() {
    await this.refreshRules().catch((e) => this.log.warn(`rules: ${(e as Error).message}`));
    await this.poll();
    await this.syncFunding().catch((e) => this.log.warn(`funding: ${(e as Error).message}`));
    this.timers.push(setInterval(() => void this.poll(), 5_000));
    this.timers.push(setInterval(() => void this.syncFunding().catch((e) => this.log.warn(`funding: ${(e as Error).message}`)), 120_000));
    this.timers.push(setInterval(() => void this.refreshRules().catch((e) => this.log.warn(`rules: ${(e as Error).message}`)), 6 * 3_600_000));
  }

  stop() {
    this.timers.forEach(clearInterval);
  }

  now() {
    return Date.now();
  }

  mark(): { price: number; time: number } | null {
    return this.premium ? { price: this.premium.markPrice, time: this.premium.time } : null;
  }

  markAgeMs(): number | null {
    return this.premium ? this.now() - this.premium.time : null;
  }

  async freshBook(): Promise<Book> {
    this.book = await binanceUmDepth('BTCUSDT', 50);
    return this.book;
  }

  async freshPremium(): Promise<PremiumIndex> {
    this.premium = await binancePremiumIndex('BTCUSDT');
    return this.premium;
  }

  async syncFunding() {
    return syncFunding(this.db.pool, 'BTCUSDT', Date.UTC(2021, 4, 1));
  }

  async refreshRules() {
    const [info, pi] = await Promise.all([binanceUmSymbolInfo('BTCUSDT'), binancePremiumIndex('BTCUSDT')]);
    this.rules = parseRules(info);
    this.rulesAt = Date.now();
    await this.db.pool.query(
      `INSERT INTO futures_rule_snapshots (symbol, fetched_at, mark_price, mark_time, rules, raw) VALUES ($1, now(), $2, $3, $4, $5)`,
      ['BTCUSDT', pi.markPrice, new Date(pi.time), JSON.stringify(this.rules), JSON.stringify({ symbol: info, premiumIndex: pi })],
    );
  }

  private async poll() {
    try {
      const [pi, book] = await Promise.all([binancePremiumIndex('BTCUSDT'), binanceUmDepth('BTCUSDT', 50)]);
      this.premium = pi;
      this.book = book;
      this.error = null;
    } catch (e) {
      this.error = (e as Error).message;
    }
  }
}
