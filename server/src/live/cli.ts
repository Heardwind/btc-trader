import { Pool } from 'pg';
import { config } from '../config';
import { migrate } from '../db/migrate';
import { ACTIVATION_PHRASE, activateLiveAccount, createLiveAccount, disableLiveAccount, explainLiveOrder, setLivePause } from './accounts';
import { BinanceSpotRest } from './binance-spot';
import { CredentialStore, restFor } from './credential-store';
import { parseSymbol } from './filters';
import { preflight } from './preflight';

/**
 * Live account administration (docs/LIVE.md). Every command except `activate` / `resume` is read-only or makes the
 * bot do LESS. No command prints key material.
 *
 *   node dist/live/cli.js create  --name main --env testnet|production --strategy voltarget_50@1 [--allowlist BTC,USDT,USDC] [--limits '{"maxOrderUsdt":200}']
 *   node dist/live/cli.js preflight --name main        read-only: account, permissions, balances, target, intended orders, costs
 *   node dist/live/cli.js activate --name main --confirm "ACTIVATE main ON PRODUCTION" --note "why"
 *   node dist/live/cli.js pause --name main --reason "..." | resume --name main | disable --name main
 *   node dist/live/cli.js status
 *   node dist/live/cli.js resolve-no-order --name main --order CLIENT_ID   read-only: why the order blocks, what evidence releases it
 *   node dist/live/cli.js public-check --env testnet|production   unauthenticated: time, BTCUSDT filters, book
 */

const arg = (k: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

async function main() {
  const cmd = process.argv[2];
  const pool = new Pool({ connectionString: config.databaseUrl });
  await migrate(pool);
  const acct = async () => {
    const a = (await pool.query(`SELECT * FROM live_accounts WHERE name=$1`, [arg('name')])).rows[0];
    if (!a) throw new Error(`no live account named ${arg('name')}`);
    return a;
  };
  const exchange = (env: string) => {
    // Same source as the scheduler: the backend .env (or a legacy key file), see credential-store.ts.
    if (env === 'testnet' || env === 'production') return restFor(env, new CredentialStore().credentials(env));
    throw new Error('simulator accounts are only used by the verification scripts');
  };
  try {
    if (cmd === 'create') {
      const id = await createLiveAccount(pool, { name: arg('name')!, environment: arg('env') as 'testnet' | 'production', strategyId: arg('strategy')!, scope: arg('allowlist') ? 'allowlist' : 'dedicated', allowlist: arg('allowlist')?.split(','), limits: arg('limits') ? JSON.parse(arg('limits')!) : undefined });
      console.log(`created live account #${id} (state: disabled). Next: preflight, then activate with --confirm "${ACTIVATION_PHRASE(arg('name')!, arg('env')!)}"`);
    } else if (cmd === 'preflight') {
      const a = await acct();
      console.log(JSON.stringify(await preflight(pool, exchange(a.environment), a), null, 2));
    } else if (cmd === 'activate') {
      const a = await acct();
      if (a.environment === 'production') {
        const pf = a.last_preflight as { ok?: boolean; at?: string; problems?: string[] } | null;
        if (!pf?.ok || !pf.at || Date.now() - Date.parse(pf.at) > 24 * 3_600_000) throw new Error(`run a passing preflight within the last 24 h first (last: ${pf?.at ?? 'none'}${pf?.problems?.length ? `; problems: ${pf.problems.join('; ')}` : ''})`);
        if (!config.live.productionEnabled) console.warn('note: LIVE_PRODUCTION_ENABLED is not true on this server, so no production order will be sent until it is set and the server restarted');
      }
      await activateLiveAccount(pool, a.name, arg('confirm') ?? '', arg('note') ?? 'activated from the CLI');
      console.log(`${a.name} is ACTIVE (${a.environment}, ${a.strategy_id}). Pause any time: node dist/live/cli.js pause --name ${a.name} --reason "..."`);
    } else if (cmd === 'pause' || cmd === 'resume') {
      const state = await setLivePause(pool, arg('name')!, cmd === 'pause', arg('reason') ?? 'paused from the CLI');
      console.log(`${arg('name')} ${state}`);
    } else if (cmd === 'disable') {
      console.log(`${arg('name')} ${await disableLiveAccount(pool, arg('name')!)}`);
    } else if (cmd === 'resolve-no-order') {
      // Read-only since migration 011: shows the evidence the scheduler uses; --confirm / --evidence change nothing.
      const r = await explainLiveOrder(pool, arg('name')!, arg('order') ?? '');
      console.log(r.text);
      if (arg('confirm') || arg('evidence')) console.log('Note: --confirm and --evidence are recorded nowhere and do not release an order.');
      if (!r.released) process.exitCode = 2;
    } else if (cmd === 'status') {
      console.table((await pool.query(`SELECT id, name, environment, strategy_id, scope, CASE WHEN state <> 'active'
        AND EXISTS (SELECT 1 FROM live_orders WHERE account_id=live_accounts.id AND dispatch_pending)
        THEN CASE state WHEN 'paused' THEN 'pause pending' ELSE 'disable pending' END ELSE state END AS state,
        activated_at, last_cycle_at FROM live_accounts ORDER BY id`)).rows);
      console.table((await pool.query(`SELECT a.name, o.client_order_id, o.status, o.dispatch_pending, o.not_found_count, o.send_outcome, o.watch, o.last_error
        FROM live_orders o JOIN live_accounts a ON a.id=o.account_id
        WHERE o.watch OR o.dispatch_pending OR o.status IN ('INTENT','SUBMITTING','NEW','PARTIALLY_FILLED','UNKNOWN','RECONCILING','REVIEW_REQUIRED') ORDER BY o.id`)).rows);
      console.table((await pool.query(`SELECT a.name, c.status, c.waiting_for FROM live_accounts a JOIN LATERAL (SELECT status, waiting_for FROM live_cycles
        WHERE account_id=a.id AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1) c ON true ORDER BY a.id`)).rows);
      console.log(`LIVE_PRODUCTION_ENABLED=${config.live.productionEnabled}; testnet key file ${config.live.testnetKeyFile ? 'configured' : 'not configured'}; production key file ${config.live.productionKeyFile ? 'configured' : 'not configured'}`);
    } else if (cmd === 'public-check') {
      const env = (arg('env') ?? 'testnet') as 'testnet' | 'production';
      const ex = new BinanceSpotRest(env, null);
      const t = await ex.serverTime();
      const [s] = await ex.exchangeInfo(['BTCUSDT']);
      const r = parseSymbol(s);
      const [bk] = await ex.bookTickers(['BTCUSDT']);
      const avg = await ex.avgPrice('BTCUSDT');
      console.log(JSON.stringify({ environment: env, serverTime: new Date(t).toISOString(), clockOffsetMs: t - Date.now(), btcusdt: { status: r.status, stepSize: r.stepSize, minQty: r.minQty, tickSize: r.tickSize, minNotional: r.minNotional, applyMinToMarket: r.applyMinToMarket, maxNotional: r.maxNotional, percentPriceBySide: r.percentPrice, orderTypes: r.orderTypes }, book: bk, avgPrice: avg }, null, 2));
    } else {
      console.log('commands: create | preflight | activate | pause | resume | disable | resolve-no-order | status | public-check');
    }
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
