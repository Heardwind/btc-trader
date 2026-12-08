#!/usr/bin/env node
/* Local Binance Spot REST simulator for the connection preview (never contacts Binance).
 *
 * Serves the endpoints BinanceSpotRest uses, backed by SimExchange (dist/live/sim-exchange.js), and verifies signatures
 * like Binance: X-MBX-APIKEY must be a registered synthetic key; HMAC-SHA256 hex or Ed25519 base64 over the query
 * string before &signature. Unknown key -> -2015, bad signature -> -1022, late request -> -1021.
 *
 *   SIM_PORT=8765 SIM_CREDENTIALS=/path/creds.json node review/binance-sim-http.cjs
 *   creds.json: {"hmac":[{"apiKey":"...","secret":"..."}], "ed25519":[{"apiKey":"...","publicKeyPem":"..."}],
 *                "balances":{"<apiKey>":{"USDT":0}}}
 *
 *   optional "readOnly":["<apiKey>"]: a key without "Enable Spot & Margin Trading": the account read reports
 *   canTrade=false and POST /api/v3/order answers -2015 (as Binance does for such a key).
 * Accounts report permission groups like Binance does today ("TRD_GRP_072", "PRE_MARKET"), not "SPOT".
 *
 * Test-only endpoints (loopback): GET /__sim/stats (request counts, order submissions), POST /__sim/deposit?asset=&amount=
 */
const http = require('http');
const { createHmac, createPublicKey, verify } = require('crypto');
const { readFileSync } = require('fs');
const { SimExchange } = require('../dist/live/sim-exchange');

const port = Number(process.env.SIM_PORT ?? 8765);
const cfg = JSON.parse(readFileSync(process.env.SIM_CREDENTIALS, 'utf8'));
const keys = new Map();
for (const k of cfg.hmac ?? []) keys.set(k.apiKey, { kind: 'HMAC', secret: k.secret });
for (const k of cfg.ed25519 ?? []) keys.set(k.apiKey, { kind: 'Ed25519', pub: createPublicKey(k.publicKeyPem) });
const readOnly = new Set(cfg.readOnly ?? []);

// One simulated account per API key (each key = a separate Binance account).
const accounts = new Map();
function sim(apiKey) {
  if (!accounts.has(apiKey)) {
    const ex = new SimExchange();
    ex.setBook('BTCUSDT', Number(process.env.SIM_BTC_PRICE ?? 60000));
    ex.setBook('BTCUSDC', Number(process.env.SIM_BTC_PRICE ?? 60000));
    ex.setBook('USDCUSDT', 1);
    ex.setBook('ETHUSDT', 3000);
    for (const [a, q] of Object.entries(cfg.balances?.[apiKey] ?? {})) if (q > 0) ex.deposit(a, q);
    accounts.set(apiKey, ex);
  }
  return accounts.get(apiKey);
}
const stats = { requests: 0, signed: 0, rejectedAuth: 0, orderSubmissions: 0, byPath: {} };
const publicEx = new SimExchange();
publicEx.setBook('BTCUSDT', Number(process.env.SIM_BTC_PRICE ?? 60000));
publicEx.setBook('BTCUSDC', Number(process.env.SIM_BTC_PRICE ?? 60000));
publicEx.setBook('USDCUSDT', 1);
publicEx.setBook('ETHUSDT', 3000);

const s8 = (x) => (Number.isFinite(x) ? x.toFixed(8) : String(x));
const orderJson = (o) => ({ symbol: o.symbol, orderId: o.orderId, clientOrderId: o.clientOrderId, price: s8(o.price), origQty: s8(o.origQty), executedQty: s8(o.executedQty), cummulativeQuoteQty: s8(o.cummulativeQuoteQty), status: o.status, timeInForce: 'IOC', type: o.type, side: o.side, time: o.time, transactTime: o.time,
  fills: (o.fills ?? []).map((f) => ({ tradeId: f.tradeId, price: s8(f.price), qty: s8(f.qty), commission: s8(f.commission), commissionAsset: f.commissionAsset })) });

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function authenticate(req, raw) {
  stats.signed++;
  const apiKey = req.headers['x-mbx-apikey'];
  const k = keys.get(apiKey);
  if (!k) return { err: [401, { code: -2015, msg: 'Invalid API-key, IP, or permissions for action.' }] };
  const i = raw.lastIndexOf('&signature=');
  if (i < 0) return { err: [400, { code: -1102, msg: "Mandatory parameter 'signature' was not sent, was empty/null, or malformed." }] };
  const payload = raw.slice(0, i);
  const sig = decodeURIComponent(raw.slice(i + 11));
  const ok = k.kind === 'HMAC' ? createHmac('sha256', k.secret).update(payload).digest('hex') === sig : verify(null, Buffer.from(payload), k.pub, Buffer.from(sig, 'base64'));
  if (!ok) return { err: [400, { code: -1022, msg: 'Signature for this request is not valid.' }] };
  const q = new URLSearchParams(payload);
  const ts = Number(q.get('timestamp'));
  if (!(Date.now() - ts <= Number(q.get('recvWindow') ?? 5000)) || ts > Date.now() + 1000) return { err: [400, { code: -1021, msg: 'Timestamp for this request is outside of the recvWindow.' }] };
  return { apiKey, q };
}

http
  .createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const raw = u.search.slice(1);
    stats.requests++;
    const key = `${req.method} ${u.pathname}`;
    stats.byPath[key] = (stats.byPath[key] ?? 0) + 1;
    try {
      if (u.pathname === '/__sim/stats') return send(res, 200, stats);
      if (u.pathname === '/__sim/deposit' && req.method === 'POST') {
        const apiKey = u.searchParams.get('apiKey');
        sim(apiKey).deposit(u.searchParams.get('asset'), Number(u.searchParams.get('amount')));
        return send(res, 200, { ok: true });
      }
      if (u.pathname === '/api/v3/time') return send(res, 200, { serverTime: Date.now() });
      if (u.pathname === '/api/v3/exchangeInfo') {
        const syms = u.searchParams.get('symbols');
        return send(res, 200, { symbols: syms ? await publicEx.exchangeInfo(JSON.parse(syms)) : await publicEx.allSymbols() });
      }
      if (u.pathname === '/api/v3/ticker/bookTicker') {
        const t = await publicEx.bookTickers(JSON.parse(u.searchParams.get('symbols') ?? '[]'));
        return send(res, 200, t.map((x) => ({ symbol: x.symbol, bidPrice: s8(x.bid), askPrice: s8(x.ask) })));
      }
      if (u.pathname === '/api/v3/avgPrice') return send(res, 200, { mins: 5, price: s8(await publicEx.avgPrice(u.searchParams.get('symbol'))) });
      if (u.pathname.startsWith('/sapi/')) return send(res, 404, { code: -1, msg: 'not on the spot testnet' });
      const signedPaths = ['/api/v3/account', '/api/v3/openOrders', '/api/v3/order', '/api/v3/myTrades'];
      if (!signedPaths.includes(u.pathname)) return send(res, 404, { code: -1, msg: `unknown path ${u.pathname}` });
      if (u.pathname === '/api/v3/order' && req.method === 'POST') stats.orderSubmissions++;
      const a = authenticate(req, raw);
      if (a.err) {
        stats.rejectedAuth++;
        return send(res, ...a.err);
      }
      if (u.pathname === '/api/v3/order' && req.method === 'POST' && readOnly.has(a.apiKey)) {
        stats.rejectedReadOnly = (stats.rejectedReadOnly ?? 0) + 1;
        return send(res, 401, { code: -2015, msg: 'Invalid API-key, IP, or permissions for action.' });
      }
      const ex = sim(a.apiKey);
      const q = a.q;
      if (u.pathname === '/api/v3/account') {
        const acct = await ex.account();
        return send(res, 200, { canTrade: !readOnly.has(a.apiKey), canWithdraw: false, canDeposit: true, accountType: 'SPOT', permissions: ['TRD_GRP_072', 'PRE_MARKET'], updateTime: acct.updateTime, uid: 1,
          commissionRates: { maker: String(acct.makerCommission), taker: String(acct.takerCommission), buyer: '0', seller: '0' },
          balances: acct.balances.map((b) => ({ asset: b.asset, free: s8(b.free), locked: s8(b.locked) })) });
      }
      if (u.pathname === '/api/v3/openOrders') return send(res, 200, (await ex.openOrders()).map(orderJson));
      if (u.pathname === '/api/v3/order' && req.method === 'GET') {
        const o = await ex.queryOrder(q.get('symbol'), q.get('origClientOrderId'));
        return o ? send(res, 200, orderJson(o)) : send(res, 400, { code: -2013, msg: 'Order does not exist.' });
      }
      if (u.pathname === '/api/v3/order' && req.method === 'POST') {
        const o = Object.fromEntries(q.entries());
        const r = await ex.newOrder({ ...o, timestamp: undefined, recvWindow: undefined });
        return send(res, 200, orderJson(r));
      }
      if (u.pathname === '/api/v3/myTrades') {
        const t = await ex.myTrades(q.get('symbol'), Number(q.get('orderId')));
        return send(res, 200, t.map((x) => ({ symbol: q.get('symbol'), id: x.id, orderId: x.orderId, price: s8(x.price), qty: s8(x.qty), quoteQty: s8(x.quoteQty), commission: s8(x.commission), commissionAsset: x.commissionAsset, time: x.time, isBuyer: x.isBuyer })));
      }
      return send(res, 404, { code: -1, msg: 'unknown' });
    } catch (e) {
      if (e && e.code !== undefined && e.constructor.name === 'ExchangeRejected') return send(res, 400, { code: e.code, msg: e.message.replace(/^Binance -?\d+: /, '') });
      return send(res, 500, { code: -1000, msg: String(e && e.message) });
    }
  })
  .listen(port, '127.0.0.1', () => console.log(`binance simulator on http://127.0.0.1:${port} (synthetic credentials only)`));
