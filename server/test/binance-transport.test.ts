import http from 'http';
import net from 'net';
import { afterAll, describe, expect, it } from 'vitest';
import { BinanceSpotRest } from '../src/live/binance-spot';
import { ExchangeNotSent, ExchangeUnknown } from '../src/live/exchange';

// Local sockets only (127.0.0.1); synthetic credentials. No Binance endpoint is contacted.
const creds = { apiKey: 'synthetic', signer: () => 'sig', kind: 'HMAC' as const };
const order = { symbol: 'BTCUSDT', side: 'BUY' as const, type: 'LIMIT' as const, timeInForce: 'IOC' as const, quantity: '0.001', price: '40000', newClientOrderId: 'bt1x1l0' };
const servers: (http.Server | net.Server)[] = [];
afterAll(() => servers.forEach((s) => s.close()));

async function freePort() {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

describe('Binance REST dispatch evidence', () => {
  it('a refused connection is reported as provably not sent', async () => {
    const ex = new BinanceSpotRest('testnet', creds, { baseUrl: `http://127.0.0.1:${await freePort()}` });
    await expect(ex.newOrder(order)).rejects.toBeInstanceOf(ExchangeNotSent);
  });

  it('a request that was delivered but got no answer stays unknown', async () => {
    const srv = http.createServer(() => undefined); // accepts the request, never answers
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const ex = new BinanceSpotRest('testnet', creds, { baseUrl: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`, timeoutMs: 300 });
    const err = await ex.newOrder(order).catch((e) => e);
    expect(err).toBeInstanceOf(ExchangeUnknown);
    expect(err).not.toBeInstanceOf(ExchangeNotSent);
  });

  it('a connection reset after the request was written stays unknown', async () => {
    const srv = net.createServer((sock) => sock.once('data', () => sock.resetAndDestroy()));
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const ex = new BinanceSpotRest('testnet', creds, { baseUrl: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}` });
    const err = await ex.newOrder(order).catch((e) => e);
    expect(err).toBeInstanceOf(ExchangeUnknown);
  });

  it('the order is signed with the caller-fixed timestamp and recvWindow', async () => {
    let query = '';
    const srv = http.createServer((req, res) => {
      query = req.url ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ symbol: 'BTCUSDT', orderId: 1, clientOrderId: 'bt1x1l0', status: 'EXPIRED', side: 'BUY', type: 'LIMIT', price: '40000', origQty: '0.001', executedQty: '0', cummulativeQuoteQty: '0', transactTime: 1, fills: [] }));
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const ex = new BinanceSpotRest('testnet', creds, { baseUrl: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`, recvWindowMs: 9999 });
    await ex.newOrder({ ...order, timestamp: 1_780_000_000_123, recvWindow: 5000 });
    const p = new URLSearchParams(query.split('?')[1]);
    expect(p.get('timestamp')).toBe('1780000000123');
    expect(p.get('recvWindow')).toBe('5000');
    expect(p.getAll('timestamp')).toHaveLength(1);
  });
});
