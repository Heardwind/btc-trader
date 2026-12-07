import { Pool } from 'pg';
import { LIVE_STRATEGIES } from './allocation';
import { LiveLimits } from './live-engine';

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
  const a = (await pool.query(`SELECT * FROM live_accounts WHERE ${typeof idOrName === 'number' ? 'id' : 'name'}=$1`, [idOrName])).rows[0];
  if (!a) throw new Error('no such live account');
  if (!paused && !a.activated_at) throw new Error('account was never activated; use the activation command');
  if (a.state === 'disabled') throw new Error('account is disabled');
  await pool.query(`UPDATE live_accounts SET state=$2, paused_at=$3, pause_reason=$4, updated_at=now() WHERE id=$1`, [a.id, paused ? 'paused' : 'active', paused ? new Date() : null, paused ? reason : null]);
  await pool.query(`INSERT INTO system_events (level, kind, message) VALUES ('warn','live_pause',$1)`, [`live account ${a.name} ${paused ? `PAUSED: ${reason}` : 'RESUMED'}`]);
}

export async function disableLiveAccount(pool: Pool, name: string) {
  await pool.query(`UPDATE live_accounts SET state='disabled', updated_at=now() WHERE name=$1`, [name]);
}
