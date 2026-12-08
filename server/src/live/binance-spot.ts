import { createHmac, createPrivateKey, KeyObject, sign } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { RawSymbol } from './filters';
import { AccountInfo, ApiRestrictions, BookTicker, ExchangeNotSent, ExchangeRejected, ExchangeUnknown, NewOrder, OrderState, SpotExchange, Trade } from './exchange';

/** Connection-establishment failures: the request was provably never transmitted. Resets and timeouts are not here. */
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

/**
 * Binance Spot REST client (docs: github.com/binance/binance-spot-api-docs, rest-api.md, read 2026-12-07).
 * - testnet:    https://testnet.binance.vision   (separate keys from testnet.binance.vision)
 * - production: https://api.binance.com
 * Credentials are read ONLY on the server, from the backend .env (credential-store.ts) or a legacy key file outside the
 * repository (see docs/LIVE.md), and are never logged, returned by the API, or included in error messages.
 */

export const BASE_URLS = { testnet: 'https://testnet.binance.vision', production: 'https://api.binance.com' } as const;

export interface Credentials {
  apiKey: string;
  signer: (payload: string) => string;
  kind: 'HMAC' | 'Ed25519';
}

/** HMAC-SHA256 hex signature (rest-api.md "SIGNED Endpoint Examples"). */
export const hmacSignature = (secret: string, payload: string) => createHmac('sha256', secret).update(payload).digest('hex');
/** Ed25519 signature, base64 (must be URL-encoded when sent). */
export const ed25519Signature = (key: KeyObject, payload: string) => sign(null, Buffer.from(payload), key).toString('base64');

/**
 * Key file: JSON {"apiKey": "...", "secretKey": "..."} (HMAC) or {"apiKey": "...", "privateKeyFile": "/path/key.pem"}
 * (Ed25519, recommended by Binance). The file must not be readable by group/others (chmod 600).
 */
export function loadCredentials(path: string | undefined): Credentials | null {
  if (!path) return null;
  const st = statSync(path);
  if ((st.mode & 0o077) !== 0) throw new Error(`Key file ${path} is readable by group/others; run: chmod 600 ${path}`);
  const j = JSON.parse(readFileSync(path, 'utf8')) as { apiKey?: string; secretKey?: string; privateKeyFile?: string };
  if (!j.apiKey) throw new Error(`Key file ${path} has no apiKey`);
  if (j.secretKey) {
    const secret = j.secretKey;
    return { apiKey: j.apiKey, kind: 'HMAC', signer: (p) => hmacSignature(secret, p) };
  }
  if (j.privateKeyFile) {
    const kst = statSync(j.privateKeyFile);
    if ((kst.mode & 0o077) !== 0) throw new Error(`Private key ${j.privateKeyFile} is readable by group/others; chmod 600 it`);
    const key = createPrivateKey(readFileSync(j.privateKeyFile));
    return { apiKey: j.apiKey, kind: 'Ed25519', signer: (p) => encodeURIComponent(ed25519Signature(key, p)) };
  }
  throw new Error(`Key file ${path} needs secretKey (HMAC) or privateKeyFile (Ed25519)`);
}

/** Binance API keys and HMAC secrets are alphanumeric; anything else is a paste error (and could not be stored safely). */
const KEY_RE = /^[A-Za-z0-9]{16,256}$/;

/**
 * Credentials from values entered on the dashboard or read from the backend .env. Ed25519 private keys are PEM (PKCS#8),
 * as generated for Binance; they are normalised to their canonical PEM. Error messages never contain the values.
 */
export function credentialsFromValues(v: { kind: 'HMAC' | 'Ed25519'; apiKey: string; apiSecret?: string; privateKey?: string }): Credentials & { canonical: Record<string, string> } {
  const apiKey = (v.apiKey ?? '').trim();
  if (!KEY_RE.test(apiKey)) throw new Error('API key must be 16-256 letters and digits');
  if (v.kind === 'HMAC') {
    const secret = (v.apiSecret ?? '').trim();
    if (!KEY_RE.test(secret)) throw new Error('API secret must be 16-256 letters and digits');
    return { apiKey, kind: 'HMAC', signer: (p) => hmacSignature(secret, p), canonical: { API_KEY: apiKey, API_SECRET: secret } };
  }
  if (v.kind === 'Ed25519') {
    let key: KeyObject;
    try {
      key = createPrivateKey((v.privateKey ?? '').trim());
    } catch {
      throw new Error('private key is not a valid PEM private key');
    }
    if (key.asymmetricKeyType !== 'ed25519') throw new Error(`private key is ${key.asymmetricKeyType ?? 'not asymmetric'}, not Ed25519`);
    const pem = String(key.export({ type: 'pkcs8', format: 'pem' }));
    return { apiKey, kind: 'Ed25519', signer: (p) => encodeURIComponent(ed25519Signature(key, p)), canonical: { API_KEY: apiKey, PRIVATE_KEY: pem } };
  }
  throw new Error('credential type must be HMAC or Ed25519');
}

const num = (x: unknown) => Number(x);

function parseOrder(o: Record<string, unknown>): OrderState {
  return {
    symbol: String(o.symbol),
    orderId: num(o.orderId),
    clientOrderId: String(o.clientOrderId ?? o.origClientOrderId),
    status: String(o.status),
    side: o.side as 'BUY' | 'SELL',
    type: String(o.type),
    price: num(o.price),
    origQty: num(o.origQty),
    executedQty: num(o.executedQty),
    cummulativeQuoteQty: num(o.cummulativeQuoteQty),
    time: o.transactTime !== undefined ? num(o.transactTime) : o.time !== undefined ? num(o.time) : undefined,
    fills: Array.isArray(o.fills)
      ? (o.fills as Record<string, unknown>[]).map((f) => ({ tradeId: num(f.tradeId), price: num(f.price), qty: num(f.qty), commission: num(f.commission), commissionAsset: String(f.commissionAsset) }))
      : undefined,
  };
}

export class BinanceSpotRest implements SpotExchange {
  readonly hasCredentials: boolean;
  private offsetMs = 0; // serverTime - localTime, refreshed by serverTime()
  private allCache: { at: number; symbols: RawSymbol[] } | null = null;
  readonly recvWindowMs: number;

  constructor(readonly environment: 'testnet' | 'production', private readonly creds: Credentials | null, opts: { recvWindowMs?: number; timeoutMs?: number; baseUrl?: string } = {}) {
    this.hasCredentials = !!creds;
    this.recvWindowMs = opts.recvWindowMs ?? 5000;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.base = opts.baseUrl ?? BASE_URLS[environment];
  }
  private readonly timeoutMs: number;
  private readonly base: string;

  private async request(method: 'GET' | 'POST', path: string, params: Record<string, string | number | boolean | undefined>, signed: boolean): Promise<unknown> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
    const headers: Record<string, string> = {};
    let url: string;
    if (signed) {
      if (!this.creds) throw new ExchangeRejected(-1, 'no API key configured for this environment');
      // A caller may fix the timestamp and recvWindow (order dispatch does, so the deadline is known in advance).
      if (!q.has('recvWindow')) q.set('recvWindow', String(this.recvWindowMs));
      if (!q.has('timestamp')) q.set('timestamp', String(Date.now() + this.offsetMs));
      // Binance accepts only ^[0-9]{1,20}$ milliseconds. Refuse anything else here, before a byte is sent.
      if (!/^[0-9]{1,20}$/.test(q.get('timestamp') ?? '') || !/^[0-9]{1,20}$/.test(q.get('recvWindow') ?? '')) {
        throw new ExchangeNotSent(`${method} ${path}: timestamp/recvWindow must be integer milliseconds (request not sent)`);
      }
      const payload = q.toString();
      q.set('signature', '__SIG__');
      headers['X-MBX-APIKEY'] = this.creds.apiKey;
      url = `${this.base}${path}?${q.toString().replace('signature=__SIG__', `signature=${this.creds.signer(payload)}`)}`;
    } else {
      url = `${this.base}${path}${q.toString() ? `?${q.toString()}` : ''}`;
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await fetch(url, { method, headers, signal: ctl.signal });
    } catch (e) {
      // The connection was never established: no byte of the request left this process.
      const code = (e as { cause?: { code?: string } }).cause?.code;
      if (code && NOT_SENT_CODES.has(code)) throw new ExchangeNotSent(`${method} ${path}: ${code} (connection not established; request not sent)`);
      // Network failure or timeout: Binance may or may not have received it.
      throw new ExchangeUnknown(`${method} ${path}: ${(e as Error).name === 'AbortError' ? `no response within ${this.timeoutMs} ms` : (e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    if (res.status >= 500) throw new ExchangeUnknown(`${method} ${path}: HTTP ${res.status} (execution status unknown per Binance docs)`);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ExchangeUnknown(`${method} ${path}: HTTP ${res.status}, unparseable body`);
    }
    if (res.status >= 400) {
      const b = body as { code?: number; msg?: string };
      if (method === 'POST' && (b.code === -1006 || b.code === -1007)) {
        throw new ExchangeUnknown(`${method} ${path}: Binance ${b.code}; execution status unknown`);
      }
      throw new ExchangeRejected(b.code ?? -res.status, b.msg ?? `HTTP ${res.status}`, res.status);
    }
    return body;
  }

  /** Timestamp a signed request carries now (exchange time, using the offset from the last serverTime()). */
  async requestTimestamp() {
    return Date.now() + this.offsetMs;
  }

  /**
   * Exchange time, and the offset signed requests use (serverTime - localTime, integer ms). The first call on a fresh
   * client also pays DNS/TCP/TLS setup before Binance stamps its time, so its midpoint overstates the offset by up to
   * half the setup time (enough on a slow link to sign >1 s in Binance's future: -1021). So it samples twice and keeps
   * the sample with the shortest round trip (a warm connection), rounded to whole milliseconds and kept inside the
   * bounds that sample proves: serverTime - t1 <= offset <= serverTime - t0.
   */
  async serverTime() {
    let best: { serverTime: number; rtt: number; offset: number } | null = null;
    for (let i = 0; i < 2; i++) {
      const t0 = Date.now();
      const r = (await this.request('GET', '/api/v3/time', {}, false)) as { serverTime: number };
      const t1 = Date.now();
      const st = Number(r.serverTime);
      if (!Number.isSafeInteger(st)) throw new ExchangeUnknown(`GET /api/v3/time: serverTime is not integer milliseconds`);
      const offset = Math.min(st - t0, Math.max(st - t1, Math.round(st - (t0 + t1) / 2)));
      if (!best || t1 - t0 < best.rtt) best = { serverTime: st, rtt: t1 - t0, offset };
    }
    this.offsetMs = best!.offset;
    return best!.serverTime;
  }

  async exchangeInfo(symbols: string[]) {
    const r = (await this.request('GET', '/api/v3/exchangeInfo', { symbols: JSON.stringify(symbols) }, false)) as { symbols: RawSymbol[] };
    return r.symbols;
  }

  async allSymbols() {
    if (this.allCache && Date.now() - this.allCache.at < 3_600_000) return this.allCache.symbols;
    const r = (await this.request('GET', '/api/v3/exchangeInfo', { permissions: 'SPOT', showPermissionSets: false }, false)) as { symbols: RawSymbol[] };
    this.allCache = { at: Date.now(), symbols: r.symbols };
    return r.symbols;
  }

  async bookTickers(symbols: string[]): Promise<BookTicker[]> {
    const r = (await this.request('GET', '/api/v3/ticker/bookTicker', { symbols: JSON.stringify(symbols) }, false)) as { symbol: string; bidPrice: string; askPrice: string }[];
    return r.map((x) => ({ symbol: x.symbol, bid: num(x.bidPrice), ask: num(x.askPrice) }));
  }

  async avgPrice(symbol: string) {
    return num(((await this.request('GET', '/api/v3/avgPrice', { symbol }, false)) as { price: string }).price);
  }

  async account(): Promise<AccountInfo> {
    const a = (await this.request('GET', '/api/v3/account', { omitZeroBalances: true }, true)) as Record<string, unknown>;
    const cr = a.commissionRates as { maker: string; taker: string } | undefined;
    return {
      canTrade: !!a.canTrade,
      canWithdraw: !!a.canWithdraw,
      canDeposit: !!a.canDeposit,
      accountType: String(a.accountType),
      permissions: (a.permissions as string[]) ?? [],
      takerCommission: cr ? num(cr.taker) : num(a.takerCommission) / 10_000,
      makerCommission: cr ? num(cr.maker) : num(a.makerCommission) / 10_000,
      balances: ((a.balances as { asset: string; free: string; locked: string }[]) ?? []).map((b) => ({ asset: b.asset, free: num(b.free), locked: num(b.locked), freeText: String(b.free), lockedText: String(b.locked) })),
      uid: a.uid !== undefined ? num(a.uid) : undefined,
      updateTime: a.updateTime !== undefined ? num(a.updateTime) : undefined,
    };
  }

  async apiRestrictions(): Promise<ApiRestrictions | null> {
    if (this.environment !== 'production') return null; // SAPI wallet endpoints do not exist on the spot testnet
    return (await this.request('GET', '/sapi/v1/account/apiRestrictions', {}, true)) as ApiRestrictions;
  }

  async openOrders(symbol?: string) {
    return ((await this.request('GET', '/api/v3/openOrders', { symbol }, true)) as Record<string, unknown>[]).map(parseOrder);
  }

  async queryOrder(symbol: string, clientOrderId: string) {
    try {
      return parseOrder((await this.request('GET', '/api/v3/order', { symbol, origClientOrderId: clientOrderId }, true)) as Record<string, unknown>);
    } catch (e) {
      if (e instanceof ExchangeRejected && e.code === -2013) return null; // "Order does not exist."
      throw e;
    }
  }

  async newOrder(o: NewOrder) {
    const r = await this.request('POST', '/api/v3/order', { ...o, newOrderRespType: 'FULL' }, true);
    return parseOrder(r as Record<string, unknown>);
  }

  async myTrades(symbol: string, orderId: number): Promise<Trade[]> {
    const r = (await this.request('GET', '/api/v3/myTrades', { symbol, orderId }, true)) as Record<string, unknown>[];
    return r.map((t) => ({ symbol: String(t.symbol), id: num(t.id), orderId: num(t.orderId), price: num(t.price), qty: num(t.qty), quoteQty: num(t.quoteQty), commission: num(t.commission), commissionAsset: String(t.commissionAsset), time: num(t.time), isBuyer: !!t.isBuyer }));
  }
}
