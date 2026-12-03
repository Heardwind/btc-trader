import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { config } from '../config';
import { STRATEGIES } from '../strategy/registry';
import { migrate } from './migrate';

/** Paper portfolios run side by side on identical live data, with the same capital, costs and risk limits. */
const PORTFOLIOS = [
  { name: 'Baseline breakout', strategyId: 'breakout_baseline@1', status: 'active', role: 'baseline' },
  { name: 'H1 confirmed breakout', strategyId: 'breakout_confirmed@1', status: 'active', role: 'candidate' },
  { name: 'H1 + premium filter', strategyId: 'breakout_confirmed_prem@1', status: 'testing', role: 'candidate' },
  { name: 'Ablation: flow only', strategyId: 'breakout_flow@1', status: 'testing', role: 'ablation' },
  { name: 'Ablation: Coinbase only', strategyId: 'breakout_xvenue@1', status: 'testing', role: 'ablation' },
];

const canon = (o: Record<string, unknown>) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));

@Injectable()
export class DbService implements OnModuleDestroy {
  private readonly log = new Logger(DbService.name);
  readonly pool = new Pool({ connectionString: config.databaseUrl, max: 10 });

  async init(): Promise<void> {
    await migrate(this.pool);
    for (const s of STRATEGIES) {
      await this.pool.query(
        `INSERT INTO strategies (id, name, version, description, params) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO NOTHING`,
        [s.id, s.name, s.version, s.description, JSON.stringify(s.params)],
      );
      // Guard: a registered id must never change behaviour silently.
      const r = await this.pool.query(`SELECT params FROM strategies WHERE id=$1`, [s.id]);
      if (canon(r.rows[0].params) !== canon(s.params)) {
        throw new Error(`Strategy ${s.id} params differ from the stored version; bump the version instead of editing.`);
      }
    }
    for (const p of PORTFOLIOS) {
      const r = await this.pool.query(
        `INSERT INTO portfolios (name, strategy_id, mode, status, role, starting_capital)
         VALUES ($1,$2,'PAPER',$3,$4,$5) ON CONFLICT (name) DO NOTHING RETURNING id`,
        [p.name, p.strategyId, p.status, p.role, config.startingCapital],
      );
      if (r.rowCount) {
        await this.pool.query(`INSERT INTO balances (portfolio_id, usdt, btc) VALUES ($1,$2,0)`, [r.rows[0].id, config.startingCapital]);
        this.log.log(`created paper portfolio "${p.name}" with ${config.startingCapital} USDT`);
      }
    }
  }

  async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }

  async event(level: 'info' | 'warn' | 'error', kind: string, message: string, data?: unknown) {
    await this.pool.query(`INSERT INTO system_events (level, kind, message, data) VALUES ($1,$2,$3,$4)`, [level, kind, message, data ? JSON.stringify(data) : null]);
  }

  async onModuleDestroy() {
    await this.pool.end();
  }
}
