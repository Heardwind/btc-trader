import { setDefaultResultOrder } from 'dns';
import { Bar, HOUR_MS } from '../strategy/types';

// Some hosts (Coinbase) advertise IPv6 routes that time out on this network; prefer IPv4.
setDefaultResultOrder('ipv4first');

// Public market-data endpoints only. No credentials anywhere in this file.
const BINANCE_SPOT = 'https://data-api.binance.vision'; // official market-data-only host
const BINANCE_UM = 'https://fapi.binance.com';
const COINBASE = 'https://api.exchange.coinbase.com';

async function getJson<T>(url: string, timeoutMs = 10_000, attempts = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'User-Agent': 'btc-paper-research/0.1' },
      });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status} for ${url}`);
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} for ${url}: ${(await res.text()).slice(0, 200)}`), { fatal: true });
      return (await res.json()) as T;
    } catch (e) {
      last = e;
      if ((e as { fatal?: boolean }).fatal) break;
      await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }
  }
  throw last;
}

type RawKline = [number, string, string, string, string, string, number, string, number, string, string, string];

function parseKline(k: RawKline): Bar & { closeTime: number; trades: number } {
  return {
    openTime: k[0],
    open: +k[1],
    high: +k[2],
    low: +k[3],
    close: +k[4],
    volume: +k[5],
    closeTime: k[6],
    quoteVolume: +k[7],
    trades: k[8],
    takerBuyBase: +k[9],
  };
}

/** Binance spot klines. Includes the currently forming bar if endTime is not set. */
export async function binanceKlines(symbol: string, startTime?: number, limit = 1000, endTime?: number) {
  const q = new URLSearchParams({ symbol, interval: '1h', limit: String(limit) });
  if (startTime !== undefined) q.set('startTime', String(startTime));
  if (endTime !== undefined) q.set('endTime', String(endTime));
  const rows = await getJson<RawKline[]>(`${BINANCE_SPOT}/api/v3/klines?${q}`);
  return rows.map(parseKline);
}

/** Binance USD-M premium index klines: (perp mark - spot index) / index, per bar. */
export async function binancePremiumKlines(symbol: string, startTime?: number, limit = 1500, endTime?: number) {
  const q = new URLSearchParams({ symbol, interval: '1h', limit: String(limit) });
  if (startTime !== undefined) q.set('startTime', String(startTime));
  if (endTime !== undefined) q.set('endTime', String(endTime));
  const rows = await getJson<RawKline[]>(`${BINANCE_UM}/fapi/v1/premiumIndexKlines?${q}`);
  return rows.map((k) => ({ ...parseKline(k), volume: null, quoteVolume: null, takerBuyBase: null }));
}

/** Binance USD-M perpetual klines (contract last price). */
export async function binanceUmKlines(symbol: string, startTime?: number, limit = 1500, endTime?: number) {
  const q = new URLSearchParams({ symbol, interval: '1h', limit: String(limit) });
  if (startTime !== undefined) q.set('startTime', String(startTime));
  if (endTime !== undefined) q.set('endTime', String(endTime));
  return (await getJson<RawKline[]>(`${BINANCE_UM}/fapi/v1/klines?${q}`)).map(parseKline);
}

/** Binance USD-M mark-price klines (the price used for unrealized P&L and liquidation). */
export async function binanceMarkKlines(symbol: string, startTime?: number, limit = 1500, endTime?: number) {
  const q = new URLSearchParams({ symbol, interval: '1h', limit: String(limit) });
  if (startTime !== undefined) q.set('startTime', String(startTime));
  if (endTime !== undefined) q.set('endTime', String(endTime));
  const rows = await getJson<RawKline[]>(`${BINANCE_UM}/fapi/v1/markPriceKlines?${q}`);
  return rows.map((k) => ({ ...parseKline(k), volume: null, quoteVolume: null, takerBuyBase: null }));
}

export interface FundingRow {
  fundingTime: number;
  fundingRate: number;
  markPrice: number | null;
}

/** Settled funding history (actual settlement timestamps), ascending, max 1000 per call. */
export async function binanceFundingHistory(symbol: string, startTime: number, limit = 1000): Promise<FundingRow[]> {
  const q = new URLSearchParams({ symbol, startTime: String(startTime), limit: String(limit) });
  const rows = await getJson<{ fundingTime: number; fundingRate: string; markPrice?: string }[]>(`${BINANCE_UM}/fapi/v1/fundingRate?${q}`);
  return rows.map((r) => ({ fundingTime: r.fundingTime, fundingRate: +r.fundingRate, markPrice: r.markPrice ? +r.markPrice || null : null }));
}

export interface PremiumIndex {
  markPrice: number;
  indexPrice: number;
  lastFundingRate: number;
  nextFundingTime: number;
  time: number;
}

export async function binancePremiumIndex(symbol: string): Promise<PremiumIndex> {
  const r = await getJson<Record<string, string | number>>(`${BINANCE_UM}/fapi/v1/premiumIndex?symbol=${symbol}`, 5_000);
  return { markPrice: +r.markPrice, indexPrice: +r.indexPrice, lastFundingRate: +r.lastFundingRate, nextFundingTime: +r.nextFundingTime, time: +r.time };
}

/** Public USD-M exchange rules (no key). Returns the raw symbol entry. */
export async function binanceUmSymbolInfo(symbol: string): Promise<Record<string, unknown>> {
  const r = await getJson<{ symbols: Record<string, unknown>[] }>(`${BINANCE_UM}/fapi/v1/exchangeInfo`, 15_000);
  const s = r.symbols.find((x) => x.symbol === symbol);
  if (!s) throw new Error(`${symbol} not in USD-M exchangeInfo`);
  return s;
}

export async function binanceUmDepth(symbol: string, limit = 50): Promise<Book> {
  const r = await getJson<{ bids: [string, string][]; asks: [string, string][] }>(`${BINANCE_UM}/fapi/v1/depth?symbol=${symbol}&limit=${limit}`, 5_000);
  return { bids: r.bids.map(([p, q]) => [+p, +q]), asks: r.asks.map(([p, q]) => [+p, +q]), ts: Date.now() };
}

export interface Book {
  bids: [number, number][];
  asks: [number, number][];
  ts: number; // local receive time
}

export async function binanceDepth(symbol: string, limit = 100): Promise<Book> {
  const r = await getJson<{ bids: [string, string][]; asks: [string, string][] }>(
    `${BINANCE_SPOT}/api/v3/depth?symbol=${symbol}&limit=${limit}`,
    5_000,
  );
  return {
    bids: r.bids.map(([p, q]) => [+p, +q]),
    asks: r.asks.map(([p, q]) => [+p, +q]),
    ts: Date.now(),
  };
}

/**
 * Coinbase Exchange candles: [time(s), low, high, open, close, volume], newest first, max 300 per call.
 * Returns ascending bars with openTime in ms.
 */
export async function coinbaseCandles(product: string, start: number, end: number): Promise<Bar[]> {
  const q = new URLSearchParams({
    granularity: '3600',
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
  });
  const rows = await getJson<[number, number, number, number, number, number][]>(
    `${COINBASE}/products/${product}/candles?${q}`,
    15_000,
  );
  return rows
    .map(([t, low, high, open, close, vol]) => ({
      openTime: t * 1000,
      open,
      high,
      low,
      close,
      volume: vol,
      quoteVolume: null,
      takerBuyBase: null,
    }))
    .sort((a, b) => a.openTime - b.openTime);
}

export const floorHour = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;
