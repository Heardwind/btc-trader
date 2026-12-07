require('reflect-metadata');
const { Pool } = require('pg');
const { LiveService } = require('../../dist/live/live.controller');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, application_name: process.argv[2], max: 5 });
pool.on('error', () => { });
const live = new LiveService({ pool, event: async (...args) => process.send({ event: args }) });
let n = 0, now;
Date.now = () => now;
const pending = new Map();
function rpc(method, args) {
    return new Promise((resolve, reject) => {
        pending.set(++n, { resolve, reject });
        process.send({ rpc: n, method, args });
    });
}
const ex = new Proxy({ hasCredentials: true, environment: 'sim' }, {
    get: (target, key) => key in target ? target[key] : (...args) => rpc(key, args)
});
live.exchangeFor = () => ex;
const connect = pool.connect.bind(pool);
const instrumented = new WeakSet();
pool.connect = (callback) => {
    if (callback)
        return connect(callback);
    return connect().then(client => {
        if (!instrumented.has(client)) {
            instrumented.add(client);
            const query = client.query.bind(client);
            let grant = false;
            client.query = async (...args) => {
                const result = await query(...args);
                const sql = args[0];
                if (gate === 'ledger' && sql.includes('SELECT asset, qty FROM live_ledger')) {
                    gate = false;
                    await rpc('afterSubmitting', []);
                }
                else if (gate === true && sql.includes("SET status='SUBMITTING'")) {
                    grant = true;
                }
                else if (grant && sql === 'COMMIT') {
                    grant = false;
                    gate = false;
                    await rpc('afterSubmitting', []);
                }
                return result;
            };
        }
        return client;
    });
};
process.on('message', async (m) => {
    if (m.reply) {
        const p = pending.get(m.reply);
        pending.delete(m.reply);
        if (m.error) {
            const e = new Error(m.error.message);
            e.name = m.error.name;
            const { ExchangeUnknown, ExchangeRejected } = require('../../dist/live/exchange');
            p.reject(e.name === 'ExchangeUnknown' ? new ExchangeUnknown(e.message) : e.name === 'ExchangeRejected' ? new ExchangeRejected(m.error.code, e.message) : e);
        }
        else
            p.resolve(m.value);
        return;
    }
    now = m.now;
    gate = m.gate || false;
    try {
        await live.tick();
        process.send({ done: m.tick });
    }
    catch (e) {
        process.send({ done: m.tick, err: String(e) });
    }
});
