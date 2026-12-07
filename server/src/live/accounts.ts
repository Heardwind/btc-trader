import { Pool } from 'pg';
import { LIVE_STRATEGIES } from './allocation';
import { LiveLimits } from './live-engine';
import { dispatchPending, LIVE_LOCK_NS, liveTransaction, OPEN_LIVE_ORDER } from './order-safety';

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

/**
 * Explain why an order blocks an account and what evidence would release it. Read-only: operator statements and
 * negative lookups cannot establish that Binance never accepted an order (an accepted order can be invisible for a
 * while, and a worker that lost its session may still deliver its request). The scheduler re-checks Binance every
 * cycle and releases the order itself when the evidence exists.
 */
export async function explainLiveOrder(pool: Pool, name: string, cid: string): Promise<{ released: boolean; text: string }> {
  const o = (await pool.query(
    `SELECT o.*, a.state, (SELECT waiting_for FROM live_cycles WHERE account_id=a.id AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1) waiting_for
     FROM live_orders o JOIN live_accounts a ON a.id=o.account_id WHERE a.name=$1 AND o.client_order_id=$2`, [name, cid],
  )).rows[0];
  if (!o) throw new Error(`no order ${cid} on live account ${name}`);
  const deadline = o.sign_timestamp != null ? new Date(Number(o.sign_timestamp) + Number(o.recv_window_ms ?? 5000) + 1000).toISOString() : null;
  const lines = [
    `Order ${cid} on ${name} (account ${o.state}): local status ${o.status}${o.exchange_status ? `, Binance status ${o.exchange_status}` : ''}`,
    `  dispatch grant outstanding: ${o.dispatch_pending ? 'yes - the worker that holds it may still send the request' : 'no'}`,
    `  signed dispatch deadline:   ${deadline ? `${deadline} (exchange time; Binance rejects later deliveries)` : 'none recorded (order predates migration 011)'}`,
    `  sending worker's result:    ${o.send_outcome ?? 'none recorded'}`,
    `  negative lookups:           ${o.not_found_count}; last error: ${o.last_error ?? '-'}`,
    `  released on the basis of:   ${o.resolution_basis ?? '-'}${o.watch ? ' (still looked up every cycle)' : ''}`,
    `  scheduler's latest verdict: ${o.waiting_for ?? '-'}`,
  ];
  const released = !['INTENT', 'SUBMITTING', 'NEW', 'PARTIALLY_FILLED', 'UNKNOWN', 'RECONCILING', 'REVIEW_REQUIRED'].includes(o.status) && !o.dispatch_pending;
  if (!released) {
    lines.push(
      'Not changed. Operator statements and negative lookups are not evidence that Binance never accepted this order.',
      'The scheduler releases it by itself, re-checking Binance at that moment, when one of these exists:',
      '  - Binance shows the order: it is reconciled and its fills and fees are booked under this client id;',
      "  - the sending worker's record shows Binance rejected the request;",
      "  - the sending worker's record shows the request never left the process (connection not established, or the",
      '    worker lost its session before sending), and exchange time is past the dispatch deadline.',
      'Without that evidence the account stays blocked. Keep it paused or disabled, do not trade it by hand, and keep the',
      'sending worker stopped. If its process is still alive, letting it finish lets it record its result.',
    );
  }
  return { released, text: lines.join('\n') };
}

/** Former attestation-based release. Kept only to refuse: nonacceptance needs exchange evidence (see explainLiveOrder). */
export async function resolveLiveNoOrder(pool: Pool, name: string, cid: string, _confirm?: string, _evidence?: string): Promise<never> {
  const { text } = await explainLiveOrder(pool, name, cid);
  throw new Error(text);
}

/**
 * Selects another registered Spot strategy for an account. Leaves (or puts) the account PAUSED: trading under the new
 * strategy starts only with an explicit Start/Resume. Refused while an order of the account is unresolved or watched.
 * Open H4 lots of a previous ladder are RELEASED: their BTC stays in the account and the new strategy manages it.
 */
export async function changeLiveStrategy(pool: Pool, id: number, strategyId: string) {
  if (!LIVE_STRATEGIES.includes(strategyId)) throw new Error(`${strategyId} is not a registered Spot strategy (${LIVE_STRATEGIES.join(', ')})`);
  const client = await pool.connect();
  try {
    return await liveTransaction(client, async () => {
      const a = (await client.query(`SELECT * FROM live_accounts WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!a) throw new Error('no such live account');
      if (a.state === 'disabled') throw new Error('account is disabled');
      const open = (await client.query(`SELECT client_order_id FROM live_orders WHERE account_id=$1 AND (${OPEN_LIVE_ORDER} OR watch) LIMIT 3`, [id])).rows;
      if (open.length) throw new Error(`strategy not changed: order(s) ${open.map((o) => o.client_order_id).join(', ')} still need reconciliation`);
      if (a.strategy_id === strategyId && a.state === 'paused') return { changed: false, releasedLots: 0, state: a.state };
      const released = await client.query(
        `UPDATE live_ladder_lots SET status='RELEASED', note=$2, updated_at=now() WHERE account_id=$1 AND status='OPEN'`,
        [id, `strategy changed from ${a.strategy_id} to ${strategyId}: the lot's BTC stays in the account under the new strategy`],
      );
      await client.query(`DELETE FROM live_ladder_state WHERE account_id=$1`, [id]);
      await client.query(
        `UPDATE live_accounts SET strategy_id=$2, state='paused', paused_at=CASE WHEN state='paused' THEN paused_at ELSE now() END,
                pause_reason=$3, last_daily_close_done=NULL, rebalance_pending=false, updated_at=now() WHERE id=$1`,
        [id, strategyId, `strategy set to ${strategyId}; trading not started`],
      );
      await client.query(`INSERT INTO system_events (level, kind, message) VALUES ('info','live_strategy',$1)`, [`live account ${a.name}: strategy ${a.strategy_id} -> ${strategyId} (paused; ${released.rowCount} open lot(s) released)`]);
      return { changed: true, releasedLots: released.rowCount ?? 0, state: 'paused' };
    });
  } finally {
    client.release();
  }
}
