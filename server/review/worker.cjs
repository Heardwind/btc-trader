// Independent review worker: a separate OS process running the normal scheduler (LiveService.tick).
// Its database connection goes through the parent's TCP proxy (so the parent can partition it) and its
// exchange calls are forwarded to the parent's SimExchange over IPC. Test hooks only observe SQL and
// pause at a rendezvous; they never change what the engine sends or writes.
require('reflect-metadata');
const { Pool } = require('pg');
const { LiveService } = require('../dist/live/live.controller');
const { ExchangeUnknown, ExchangeRejected, ExchangeNotSent } = require('../dist/live/exchange');

const name = process.argv[2];
const pool = new Pool({ connectionString: process.env.DATABASE_URL, application_name: name, max: 4 });
pool.on('error', (e) => process.send({ log: `${name} pool idle error: ${e.message}` }));
const live = new LiveService({ pool, event: async (...a) => process.send({ event: a }) });
let now = 0;
Date.now = () => now;
let seq = 0;
const pending = new Map();
let hooks = new Set();
const rpc = (method, args) => new Promise((resolve, reject) => {
  pending.set(++seq, { resolve, reject });
  process.send({ rpc: seq, method, args });
});
const ex = new Proxy({ hasCredentials: true, environment: 'testnet' }, {
  get: (t, k) => (k in t ? t[k] : (...args) => rpc(k, args)),
});
live.exchangeFor = () => ex;

const connect = pool.connect.bind(pool);
const seen = new WeakSet();
pool.connect = (cb) => {
  if (cb) return connect(cb);
  return connect().then((client) => {
    if (seen.has(client)) return client;
    seen.add(client);
    client.on('error', (e) => process.send({ log: `${name} OBSERVED connection error: ${e.message}` }));
    const query = client.query.bind(client);
    let granting = false;
    client.query = async (...args) => {
      const result = await query(...args);
      const sql = typeof args[0] === 'string' ? args[0] : '';
      if (hooks.has('ledger') && sql.includes('SELECT asset, qty FROM live_ledger')) {
        hooks.delete('ledger');
        await rpc('hook', ['ledger']);
      } else if (sql.includes("SET status='SUBMITTING'")) {
        granting = true;
      } else if (granting && sql === 'COMMIT') {
        granting = false;
        if (hooks.has('granted')) {
          hooks.delete('granted');
          await rpc('hook', ['granted']);
        }
      }
      return result;
    };
    return client;
  });
};

process.on('message', async (m) => {
  if (m.reply) {
    const p = pending.get(m.reply);
    pending.delete(m.reply);
    if (!m.error) return p.resolve(m.value);
    const e = m.error;
    return p.reject(e.name === 'ExchangeUnknown' ? new ExchangeUnknown(e.message)
      : e.name === 'ExchangeNotSent' && ExchangeNotSent ? new ExchangeNotSent(e.message)
      : e.name === 'ExchangeRejected' ? new ExchangeRejected(e.code, e.message) : new Error(e.message));
  }
  now = m.now;
  hooks = new Set(m.hooks ?? []);
  try {
    await live.tick();
    process.send({ done: m.tick });
  } catch (e) {
    process.send({ done: m.tick, err: String(e) });
  }
});
