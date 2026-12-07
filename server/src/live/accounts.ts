import { Pool } from 'pg';
import { LIVE_STRATEGIES } from './allocation';
import { LiveLimits } from './live-engine';
import { dispatchPending, LIVE_LOCK_NS, liveTransaction } from './order-safety';

/** Live account administration shared by the CLI, the API and the tests. */

export async function createLiveAccount(pool: Pool, a: { name: string; environment: 'sim' | 'testnet' | 'production'; strategyId: string; scope?: 'dedicated' | 'allowlist'; allowlist?: string[]; limits?: Partial<LiveLimits> }) {
  if (!LIVE_STRATEGIES.includes(a.strategyId)) throw new Error(`strategy ${a.strategyId} is not enabled for live execution (${LIVE_STRATEGIES.join(', ')})`);
  if (a.scope === 'allowlist' && !(a.allowlist ?? []).length) throw new Error('allowlist scope needs at least one asset');
  const r = await pool.query(
    `INSERT INTO live_accounts (name, environment, strategy_id, scope, allowlist, limits) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [a.name, a.environment, a.strategyId, a.scope ?? 'dedicated', (a.allowlist ?? []).map((x) => x.toUpperCase()), JSON.stringify(a.limits ?? {})],
  );
  return Number(r.rows[0].id);
}

export const ACTIVATION_PHRASE = (name: string, env: string) => `ACTIVATE ${name} ON ${env.toUpperCase()}`;

/**
 * One-time explicit activation. For production the caller must type the exact phrase; afterwards routine deposits,
 * conversions and strategy trades run without per-order approval until the account is paused or disabled.
 */
export async function activateLiveAccount(pool: Pool, name: string, confirm: string, note: string) {
  const a = (await pool.query(`SELECT * FROM live_accounts WHERE name=$1`, [name])).rows[0];
  if (!a) throw new Error(`no live account named ${name}`);
  if (confirm !== ACTIVATION_PHRASE(name, a.environment)) throw new Error(`confirmation must be exactly: ${ACTIVATION_PHRASE(name, a.environment)}`);
  await pool.query(`UPDATE live_accounts SET state='active', activated_at=now(), activation_note=$2, paused_at=NULL, pause_reason=NULL, updated_at=now() WHERE id=$1`, [a.id, note]);
  await pool.query(`INSERT INTO system_events (level, kind, message) VALUES ('warn','live_activation',$1)`, [`live account ${name} (${a.environment}, ${a.strategy_id}) ACTIVATED: ${note}`]);
}

/** Persistent pause: survives restarts; the engine keeps reconciling but sends no new order. */
export async function setLivePause(pool: Pool, idOrName: number | string, paused: boolean, reason: string) {
  const client = await pool.connect();
  try {
    return await liveTransaction(client, async () => {
      const column = typeof idOrName === 'number' ? 'id' : 'name';
      const a = (await client.query(`SELECT * FROM live_accounts WHERE ${column}=$1 FOR UPDATE`, [idOrName])).rows[0];
      if (!a) throw new Error('no such live account');
      if (a.state === 'disabled') throw new Error('account is disabled');
      if (!paused && !a.activated_at) throw new Error('account was never activated; use the activation command');
      const pending = await dispatchPending(client, a.id);
      if (!paused && pending) throw new Error('dispatch authority remains unresolved');
      const state = paused ? pending ? 'pause pending' : 'paused' : 'active';
      await client.query(`UPDATE live_accounts SET state=$2, paused_at=$3, pause_reason=$4, updated_at=now() WHERE id=$1`,
        [a.id, paused ? 'paused' : 'active', paused ? new Date() : null, paused ? reason : null]);
      await client.query(`INSERT INTO system_events (level, kind, message) VALUES ('warn','live_pause',$1)`,
        [`live account ${a.name}: ${state}${paused ? ` (${reason})` : ''}`]);
      return state;
    });
  } finally {
    client.release();
  }
}

export async function disableLiveAccount(pool: Pool, name: string) {
  const updated = await pool.query(`UPDATE live_accounts SET state='disabled', updated_at=now() WHERE name=$1 RETURNING id`, [name]);
  if (!updated.rowCount) throw new Error('no such live account');
  return await dispatchPending(pool, updated.rows[0].id) ? 'disable pending' : 'disabled';
}

/** Record external evidence of nonacceptance. The operator must first quiesce the original worker. */
export async function resolveLiveNoOrder(pool: Pool, name: string, cid: string, confirm: string, evidence: string) {
  if (!cid || confirm !== `WORKER STOPPED AND ORDER NOT ACCEPTED ${cid}` || !evidence.trim()) {
    throw new Error('Supply the order ID, exact worker-stopped confirmation and independent nonacceptance evidence');
  }
  const client = await pool.connect();
  try {
    await liveTransaction(client, async () => {
      const account = (await client.query('SELECT id FROM live_accounts WHERE name=$1', [name])).rows[0];
      if (!account) throw new Error('no such live account');
      const ownership = await client.query('SELECT pg_try_advisory_xact_lock($1,$2) AS held', [LIVE_LOCK_NS, account.id]);
      if (!ownership.rows[0].held) throw new Error('account cycle in progress; retry once it has stopped');
      const { rows } = await client.query('SELECT state FROM live_accounts WHERE id=$1 FOR UPDATE', [account.id]);
      if (rows[0].state === 'active') throw new Error('request Pause or Disable before resolving an order');
      const updated = await client.query(
        `UPDATE live_orders SET status='NOT_ACCEPTED', dispatch_pending=false, resolved_at=now(), updated_at=now(), last_error=$3
         WHERE account_id=$1 AND client_order_id=$2 AND status IN ('UNKNOWN','SUBMITTING')
         AND exchange_order_id IS NULL AND executed_qty=0 AND NOT EXISTS (SELECT 1 FROM live_fills WHERE order_id=live_orders.id)`,
        [account.id, cid, `Operator attested worker stopped and order not accepted. Evidence: ${evidence.trim()}`],
      );
      if (!updated.rowCount) throw new Error('order is absent, already resolved, or requires separate fill or historical review');
      await client.query(`INSERT INTO system_events (level,kind,message) VALUES ('warn','live_order_operator_resolution',$1)`,
        [`Account ${name}, order ${cid}: worker stopped and nonacceptance attested. Evidence: ${evidence.trim()}`]);
    });
  } finally {
    client.release();
  }
}
