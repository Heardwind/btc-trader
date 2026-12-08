import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BinanceSpotRest, hmacSignature } from '../src/live/binance-spot';
import { LIVE_STRATEGIES } from '../src/live/allocation';
import { LiveConnectionController } from '../src/live/connection.controller';

// Regression for the dashboard's "Test connection" (-1100: fractional timestamp) and "Save connection" (-1021: timestamp
// outside recvWindow). No network: fetch is replaced by an in-process emulation of Binance's timestamp rules, and the
// local clock is a deterministic fake. Synthetic credentials only; no order endpoint exists in the emulation.

const KEY = 'SYNTHETICKEY000000000000000000001';
const SECRET = 'SYNTHETICSECRET0000000000000000001';
const STRATEGY = LIVE_STRATEGIES[0];

interface Emu {
  clock: number; // local wall clock (ms) that Date.now() returns
  skewMs: number; // Binance time - local time
  coldSetupMs: number; // DNS/TCP/TLS before the first request reaches Binance
  oneWayMs: number;
  signed: { timestamp: string; recvWindow: string; serverNow: number; sigOk: boolean; code?: number }[];
  paths: string[];
}

function install(e: Emu) {
  let cold = true;
  vi.spyOn(Date, 'now').mockImplementation(() => e.clock++); // every reading advances 1 ms
  vi.stubGlobal('fetch', async (input: string) => {
    const u = new URL(input);
    e.paths.push(u.pathname);
    if (cold) {
      e.clock += e.coldSetupMs;
      cold = false;
    }
    e.clock += e.oneWayMs;
    const serverNow = e.clock + e.skewMs; // Binance stamps / validates on arrival
    e.clock += e.oneWayMs;
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (u.pathname === '/api/v3/time') return reply(200, { serverTime: serverNow });
    if (u.pathname !== '/api/v3/account') return reply(404, { code: -1, msg: 'not emulated' });
    // Binance's own checks, in its order: parameter format, signature over the exact query sent, then the window.
    const raw = u.search.slice(1);
    const at = raw.lastIndexOf('&signature=');
    const payload = raw.slice(0, at);
    const p = new URLSearchParams(payload);
    const rec = { timestamp: p.get('timestamp') ?? '', recvWindow: p.get('recvWindow') ?? '', serverNow, sigOk: raw.slice(at + 11) === hmacSignature(SECRET, payload) };
    e.signed.push(rec);
    const fail = (code: number, msg: string) => ((rec as { code?: number }).code = code, reply(400, { code, msg }));
    if (!/^[0-9]{1,20}$/.test(rec.timestamp)) return fail(-1100, "Illegal characters found in parameter 'timestamp'; legal range is '^[0-9]{1,20}$'.");
    if (!rec.sigOk) return fail(-1022, 'Signature for this request is not valid.');
    const ts = Number(rec.timestamp);
    if (ts >= serverNow + 1000 || serverNow - ts > Number(rec.recvWindow)) return fail(-1021, 'Timestamp for this request is outside of the recvWindow.');
    return reply(200, { canTrade: true, canWithdraw: false, canDeposit: true, accountType: 'SPOT', permissions: ['SPOT'], commissionRates: { maker: '0.001', taker: '0.001' }, balances: [{ asset: 'USDT', free: '100', locked: '0' }] });
  });
}

function controller() {
  const existing = { id: 1, name: 'tn', strategy_id: STRATEGY, state: 'paused', environment: 'testnet' };
  const db = { pool: { query: async () => ({ rows: [existing], rowCount: 1 }) }, event: async () => undefined };
  const live = {
    store: { path: '/nonexistent/.env', matches: () => true, save: async () => { throw new Error('must not write'); } },
    credentialStatus: () => ({ conflict: null, configured: true }),
    reloadCredentials: () => undefined,
    exclusive: <T,>(fn: () => Promise<T>) => fn(),
    tick: async () => undefined,
  };
  const c = new LiveConnectionController(db as never, live as never);
  const req = (mutating: boolean, token = '') =>
    ({ socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' }, headers: { host: 'localhost:5173', ...(mutating ? { origin: 'http://localhost:5173', 'x-csrf-token': token, 'content-type': 'application/json' } : {}) } }) as never;
  const token = (c.status(req(false)) as { csrfToken: string }).csrfToken;
  const body = { environment: 'testnet', kind: 'HMAC', apiKey: KEY, apiSecret: SECRET, name: 'tn', strategyId: STRATEGY };
  return {
    test: () => c.test(body, req(true, token)) as Promise<{ ok: boolean; problems: string[] }>,
    save: () => c.save(body, req(true, token)) as Promise<{ ok: boolean; problems?: string[] }>,
  };
}

const newEmu = (o: Partial<Emu>): Emu => ({ clock: 1_780_000_000_000, skewMs: 0, coldSetupMs: 0, oneWayMs: 20, signed: [], paths: [], ...o });

beforeEach(() => vi.restoreAllMocks());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('signed request timestamps', () => {
  it('a midpoint on a half millisecond still yields an integer offset and timestamp', async () => {
    // t0=1000, t1=1001: the old (t0+t1)/2 midpoint is 1000.5, which put "...500.5" into the signed timestamp.
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now++);
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (u: string) => {
      urls.push(u);
      return new Response(JSON.stringify(u.includes('/time') ? { serverTime: 5000 } : { permissions: [], balances: [] }), { status: 200 });
    });
    const ex = new BinanceSpotRest('testnet', { apiKey: KEY, kind: 'HMAC', signer: (p) => hmacSignature(SECRET, p) }, { baseUrl: 'http://127.0.0.1:1' });
    await ex.serverTime();
    expect(Number.isInteger(await ex.requestTimestamp())).toBe(true);
    await ex.account();
    const ts = new URL(urls.at(-1)!).searchParams.get('timestamp')!;
    expect(ts).toMatch(/^[0-9]{1,20}$/);
  });

  it('a non-integer timestamp is refused before anything is sent', async () => {
    const sent = vi.fn();
    vi.stubGlobal('fetch', sent);
    const ex = new BinanceSpotRest('testnet', { apiKey: KEY, kind: 'HMAC', signer: () => 'x' }, { baseUrl: 'http://127.0.0.1:1' });
    await expect(ex.newOrder({ symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', timeInForce: 'IOC', quantity: '0.001', price: '1', newClientOrderId: 'c', timestamp: 1.5, recvWindow: 5000 })).rejects.toThrow(/not sent/);
    expect(sent).not.toHaveBeenCalled();
  });
});

// Odd one-way delays make every old midpoint fractional; skews cover a local clock behind and ahead of Binance;
// a slow cold connection reproduces the overstated offset that signed >1 s into Binance's future.
const cases: [string, Partial<Emu>][] = [
  ['fractional midpoint, no skew', { oneWayMs: 21 }],
  ['local clock 7 s behind Binance', { skewMs: 7000, oneWayMs: 33 }],
  ['local clock 9 s ahead of Binance', { skewMs: -9000, oneWayMs: 33 }],
  ['slow cold connection (2.4 s setup)', { coldSetupMs: 2400, oneWayMs: 60 }],
  ['slow cold connection and skew', { coldSetupMs: 3000, skewMs: -4321, oneWayMs: 45 }],
];

describe.each([['Test connection', 'test'], ['Save connection (paused)', 'save']] as const)('%s', (_label, action) => {
  it.each(cases)('%s: one signed account read with a fresh integer timestamp inside the window', async (_name, o) => {
    const e = newEmu(o);
    install(e);
    const r = await controller()[action]();
    expect(r.problems ?? []).toEqual([]);
    expect(r.ok).toBe(true);
    expect(e.signed).toHaveLength(1);
    const s = e.signed[0];
    expect(s.code).toBeUndefined();
    expect(s.sigOk).toBe(true);
    expect(s.recvWindow).toBe('5000'); // not widened
    expect(Math.abs(Number(s.timestamp) - s.serverNow)).toBeLessThan(1000);
    expect(e.paths.every((p) => p === '/api/v3/time' || p === '/api/v3/account')).toBe(true); // no order, no other call
  });
});
