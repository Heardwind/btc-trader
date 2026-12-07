require('reflect-metadata');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { Pool } = require('pg');
const { migrate } = require('../../dist/db/migrate');
const { LiveService, LiveController } = require('../../dist/live/live.controller');
const { SimExchange } = require('../../dist/live/sim-exchange');

assert.match(new URL(process.env.DATABASE_URL).pathname, /upgrade_test$/);
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function main() {
  await pool.query('CREATE TABLE schema_migrations (name text PRIMARY KEY)');
  const dir = join(__dirname, '../../src/db/migrations');
  for (const file of readdirSync(dir).sort().filter(file => /^00[1-9]_/.test(file))) {
    await pool.query(readFileSync(join(dir, file), 'utf8'));
    await pool.query('INSERT INTO schema_migrations(name) VALUES ($1)', [file]);
  }
  await pool.query(`
    INSERT INTO live_accounts(name, environment, strategy_id, state) VALUES ('legacy','testnet','trend_sma100d@1','active');
    INSERT INTO live_orders(account_id,client_order_id,purpose,symbol,side,type,status,exchange_order_id,executed_qty)
    VALUES (1,'missing-fill','rebalance','BTCUSDT','BUY','LIMIT','FILLED',1000,.001),
           (1,'written-off','rebalance','BTCUSDT','BUY','LIMIT','NOT_ACCEPTED',NULL,0),
           (1,'booked-fill','rebalance','BTCUSDT','BUY','LIMIT','FILLED',1001,.001);
    INSERT INTO live_fills(account_id,order_id,symbol,trade_id,side,price,qty,quote_qty,commission,commission_asset,traded_at)
    VALUES (1,3,'BTCUSDT',2001,'BUY',40000,.001,40,.000001,'BTC',now());
    INSERT INTO live_ledger(account_id,asset,qty) VALUES (1,'USDT',60),(1,'BTC',.000999);
    INSERT INTO live_cash_flows(account_id,asset,amount,source) VALUES (1,'USDT',100,'initial');
  `);
  async function books() {
    const result = {};
    for (const table of ['live_ledger', 'live_cash_flows', 'live_fills']) {
      result[table] = (await pool.query(`SELECT * FROM ${table} ORDER BY 1,2`)).rows;
    }
    return result;
  }
  const before = await books();
  await migrate(pool);
  const db = { pool };
  const sim = new SimExchange();
  const live = new LiveService(db);
  live.exchangeFor = () => sim;
  await live.tick();
  const view = (await new LiveController(db, live).overview()).accounts[0];
  assert.deepEqual(view.orders.map(o => o.status), ['FILLED', 'REVIEW_REQUIRED', 'REVIEW_REQUIRED']);
  assert.equal(view.cycle.status, 'WAITING');
  assert.match(view.cycle.waitingFor, /missing-fill.*written-off/);
  assert.deepEqual(sim.calls, []);
  assert.deepEqual(await books(), before);
  console.log(JSON.stringify({ orders: view.orders, waiting: view.cycle.waitingFor, books: before, submissions: sim.calls }));
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => pool.end());
