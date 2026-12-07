// Independent upgrade check: build a 009-era database with representative live records, snapshot the books,
// apply 010 through the normal migrate(), and compare. Then run the normal scheduler once against a simulator.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { Pool } = require('pg');
const { migrate } = require('../dist/db/migrate');
const { LiveService, LiveController } = require('../dist/live/live.controller');
const { SimExchange } = require('../dist/live/sim-exchange');

assert.match(new URL(process.env.DATABASE_URL).pathname, /upgrade2_test$/);
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const tables = ['live_ledger', 'live_cash_flows', 'live_fills', 'live_equity'];
async function books() {
  const r = {};
  for (const t of tables) r[t] = (await pool.query(`SELECT * FROM ${t} ORDER BY 1`)).rows;
  return JSON.stringify(r);
}
async function main() {
  await pool.query('CREATE TABLE schema_migrations (name text PRIMARY KEY)');
  const dir = join(__dirname, '../src/db/migrations');
  for (const f of readdirSync(dir).sort().filter((f) => /^00[1-9]_/.test(f))) {
    await pool.query(readFileSync(join(dir, f), 'utf8'));
    await pool.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
  }
  await pool.query(`
    INSERT INTO live_accounts(name, environment, strategy_id, state) VALUES ('legacy','testnet','trend_sma100d@1','disabled'), ('other','testnet','voltarget_50@1','active');
    INSERT INTO live_orders(account_id,client_order_id,purpose,symbol,side,type,status,exchange_order_id,executed_qty,submitted_at) VALUES
      (1,'inflight-submitting','rebalance','BTCUSDT','BUY','LIMIT','SUBMITTING',NULL,0,now()),
      (1,'reconciling-partial','rebalance','BTCUSDT','BUY','LIMIT','RECONCILING',1002,.002,now()),
      (1,'canceled-missing','rebalance','BTCUSDT','SELL','LIMIT','CANCELED',1003,.001,now()),
      (1,'expired-complete','rebalance','BTCUSDT','BUY','LIMIT','EXPIRED',1004,.001,now()),
      (1,'not-accepted','rebalance','BTCUSDT','BUY','LIMIT','NOT_ACCEPTED',NULL,0,now()),
      (1,'not-sent','rebalance','BTCUSDT','BUY','LIMIT','NOT_SENT',NULL,0,now());
    INSERT INTO live_fills(account_id,order_id,symbol,trade_id,side,price,qty,quote_qty,commission,commission_asset,traded_at) VALUES
      (1,2,'BTCUSDT',3001,'BUY',40000,.001,40,.000001,'BTC',now()),
      (1,4,'BTCUSDT',3002,'BUY',40000,.001,40,.000001,'BTC',now());
    INSERT INTO live_ledger(account_id,asset,qty) VALUES (1,'USDT',20),(1,'BTC',.001998);
    INSERT INTO live_cash_flows(account_id,asset,amount,source) VALUES (1,'USDT',100,'initial');
    INSERT INTO live_equity(account_id,ts,equity_usdt,btc_share,net_contributions) VALUES (1,now(),100,0.8,100);
  `);
  const before = await books();
  const pre = (await pool.query('SELECT client_order_id, status FROM live_orders ORDER BY id')).rows;
  await migrate(pool);
  const post = (await pool.query('SELECT client_order_id, status, dispatch_pending, last_error FROM live_orders ORDER BY id')).rows;
  const after = await books();
  const sim = new SimExchange();
  sim.setBook('BTCUSDT', 42500); sim.setBook('USDCUSDT', 1);
  sim.deposit('USDT', 100);
  const db = { pool, event: async () => {} };
  const live = new LiveService(db);
  live.exchangeFor = () => sim;
  await live.tick();
  const cycles = (await pool.query('SELECT a.name, c.status, c.waiting_for FROM live_cycles c JOIN live_accounts a ON a.id=c.account_id ORDER BY c.id')).rows;
  const overview = (await new LiveController(db, live).overview()).accounts.map((a) => ({ name: a.name, state: a.state, openOrders: a.orders.filter((o) => !['FILLED', 'NOT_SENT', 'NOT_ACCEPTED', 'EXPIRED'].includes(o.status)).map((o) => `${o.client_order_id}:${o.status}`) }));
  console.log(JSON.stringify({ pre, post: post.map((o) => ({ ...o, last_error: o.last_error?.slice(0, 60) })), booksUnchangedByMigration: before === after, booksUnchangedAfterTick: before === (await books()), simCalls: sim.calls, cycles, overview }, null, 1));
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => pool.end());
