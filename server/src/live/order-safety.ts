import { Pool, PoolClient } from 'pg';

export const LIVE_LOCK_NS = 0x4c495645;
export const OPEN_LIVE_ORDER = "(dispatch_pending OR status IN ('INTENT','SUBMITTING','NEW','PARTIALLY_FILLED','UNKNOWN','RECONCILING','REVIEW_REQUIRED'))";

export async function liveTransaction<T>(client: PoolClient, action: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const result = await action();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

export async function dispatchPending(db: Pool | PoolClient, accountId: number): Promise<boolean> {
  const { rows } = await db.query('SELECT EXISTS (SELECT 1 FROM live_orders WHERE account_id=$1 AND dispatch_pending) AS pending', [accountId]);
  return rows[0].pending;
}
