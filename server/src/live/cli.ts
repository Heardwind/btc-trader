import { Pool } from 'pg';
import { config } from '../config';
import { migrate } from '../db/migrate';
import { ACTIVATION_PHRASE, activateLiveAccount, createLiveAccount, disableLiveAccount, setLivePause } from './accounts';
import { BinanceSpotRest, loadCredentials } from './binance-spot';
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
    if (env === 'testnet') return new BinanceSpotRest('testnet', loadCredentials(config.live.testnetKeyFile));
    if (env === 'production') return new BinanceSpotRest('production', loadCredentials(config.live.productionKeyFile));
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
      await setLivePause(pool, arg('name')!, cmd === 'pause', arg('reason') ?? 'paused from the CLI');
      console.log(`${arg('name')} ${cmd === 'pause' ? 'paused' : 'resumed'}`);
    } else if (cmd === 'disable') {
      await disableLiveAccount(pool, arg('name')!);
      console.log(`${arg('name')} disabled`);
    } else if (cmd === 'status') {
      console.table((await pool.query(`SELECT id, name, environment, strategy_id, scope, state, activated_at, last_cycle_at FROM live_accounts ORDER BY id`)).rows);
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
      console.log('commands: create | preflight | activate | pause | resume | disable | status | public-check');
    }
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
