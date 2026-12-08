import { BadRequestException, Body, Controller, ForbiddenException, Get, Injectable, Logger, Param, ParseIntPipe, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { config } from '../config';
import { loadCandles } from '../db/candles';
import { DbService } from '../db/db.service';
import { setLivePause } from './accounts';
import { CredEnv, CredentialStatus, CredentialStore, restFor } from './credential-store';
import { SpotExchange } from './exchange';
import { LiveAccountRow, LiveEngine } from './live-engine';
import { preflight } from './preflight';
import { holdingsView, recordHoldingsError, syncHoldings } from './holdings';
import { OPEN_LIVE_ORDER } from './order-safety';
import { liveStrategyCatalog } from './allocation';
import { liveEquityView, liveFeedView, liveFillsView, liveStateView } from './live-views';

/**
 * Runs live accounts on testnet and — only when LIVE_PRODUCTION_ENABLED=true and the account was activated —
 * production. Simulator accounts are run only by the verification scripts. Paper portfolios are unaffected.
 */
@Injectable()
export class LiveService {
  private readonly log = new Logger('Live');
  private engines = new Map<number, { env: string; engine: LiveEngine }>();
  private exchanges = new Map<string, SpotExchange | { error: string }>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  lastTickAt: number | null = null;
  /** The backend .env credential store: the one credential source for the scheduler and the connection checks. */
  readonly store = new CredentialStore();

  constructor(private readonly db: DbService) {}

  exchangeFor(env: string): SpotExchange | { error: string } {
    if (this.exchanges.has(env)) return this.exchanges.get(env)!;
    let ex: SpotExchange | { error: string };
    try {
      if (env === 'testnet' || env === 'production') ex = restFor(env, this.store.credentials(env));
      else ex = { error: 'simulator accounts run only in the verification scripts' };
    } catch (e) {
      ex = { error: (e as Error).message }; // e.g. key file permissions or a malformed value; never includes key material
    }
    this.exchanges.set(env, ex);
    return ex;
  }

  credentialStatus(env: CredEnv): CredentialStatus {
    return this.store.status(env);
  }

  /** After saving credentials: the next cycle of every account in env uses them (same as a restart for that env). */
  reloadCredentials(env: CredEnv) {
    this.exchanges.delete(env);
    for (const [id, e] of this.engines) if (e.env === env) this.engines.delete(id);
  }

  /** Runs fn while no scheduler tick runs (and keeps ticks out until it returns). */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    for (let i = 0; this.busy; i++) {
      if (i > 1200) throw new Error('the live scheduler is busy; try again');
      await new Promise((r) => setTimeout(r, 100));
    }
    this.busy = true;
    try {
      return await fn();
    } finally {
      this.busy = false;
    }
  }

  async start() {
    this.timer = setInterval(() => void this.tick().catch((e) => this.log.error(e)), config.live.cycleMs);
    void this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      this.lastTickAt = Date.now();
      const accts: LiveAccountRow[] = (await this.db.pool.query(`SELECT * FROM live_accounts WHERE environment IN ('testnet','production') AND
          (state <> 'disabled' OR EXISTS (SELECT 1 FROM live_orders WHERE account_id=live_accounts.id AND ${OPEN_LIVE_ORDER})) ORDER BY id`)).rows;
      for (const a of accts) {
        const ex = this.exchangeFor(a.environment);
        if ('error' in ex) {
          if (a.state !== 'disabled') await recordHoldingsError(this.db.pool, a.id, ex.error).catch(() => undefined);
          continue;
        }
        // Production with LIVE_PRODUCTION_ENABLED off: read-only holdings sync only (GET /api/v3/account and the key's
        // restrictions). No order cycle runs, so no order can be planned for dispatch or sent.
        if (a.environment === 'production' && !config.live.productionEnabled) {
          if (a.state !== 'disabled') await syncHoldings(this.db.pool, ex, a.id, a.environment);
          continue;
        }
        let e = this.engines.get(a.id)?.engine;
        if (!e) {
          e = new LiveEngine(this.db.pool, ex, a.id, {
            loadBars: (f, t) => loadCandles(this.db.pool, 'binance', 'BTCUSDT', f, t),
            recvWindowMs: config.live.recvWindowMs,
            productionEnabled: config.live.productionEnabled,
            log: (m) => this.log.log(m),
          });
          this.engines.set(a.id, { env: a.environment, engine: e });
        }
        try {
          await e.cycle(this.engines.size && this.lastTickAt ? 'schedule' : 'startup');
        } catch (err) {
          this.log.error(`live cycle ${a.name}: ${(err as Error).message}`);
          await this.db.event('error', 'live_cycle_error', `[live ${a.name}] cycle failed: ${(err as Error).message}`);
        }
        // The dashboard's Spot holdings: every balance, read even when the cycle stopped early (e.g. waiting on an order).
        if (a.state !== 'disabled') await syncHoldings(this.db.pool, ex, a.id, a.environment);
      }
    } finally {
      this.busy = false;
    }
  }
}

export function credentialLabel(s: CredentialStatus) {
  const src = s.source === 'key-file' ? 'key file' : s.source === 'process-environment' ? 'server process environment' : 'backend .env';
  return `${s.kind ?? ''} credentials loaded from the ${src} (server only)${s.conflict ? `; conflict: ${s.conflict}` : ''}`;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
function localOnly(req: Request) {
  if (!LOOPBACK.has(req.socket.remoteAddress ?? '')) throw new ForbiddenException('live controls are accepted only from this machine');
}

/** Time-weighted return: chains the sub-period returns between external cash flows, so deposits are not profit. */
export function timeWeightedReturn(groups: { equityBefore: number; value: number }[], equityNow: number): number | null {
  let twr = 1;
  let prevAfter: number | null = null;
  for (const g of groups) {
    if (prevAfter !== null && prevAfter > 0) twr *= g.equityBefore / prevAfter;
    prevAfter = g.equityBefore + g.value;
  }
  if (prevAfter === null || prevAfter <= 0) return null;
  return twr * (equityNow / prevAfter) - 1;
}

@Controller('api/live')
export class LiveController {
  constructor(private readonly db: DbService, private readonly live: LiveService) {}

  @Get()
  async overview() {
    const q = (sql: string, p: unknown[] = []) => this.db.pool.query(sql, p).then((r) => r.rows);
    const accounts: (LiveAccountRow & { dispatch_pending: boolean })[] = await q(`SELECT *, EXISTS (SELECT 1 FROM live_orders WHERE account_id=live_accounts.id AND dispatch_pending) AS dispatch_pending FROM live_accounts ORDER BY (state <> 'disabled') DESC, id`);
    const out = [];
    for (const a of accounts) {
      const [cycle] = await q(`SELECT * FROM live_cycles WHERE account_id=$1 ORDER BY id DESC LIMIT 1`, [a.id]);
      const flows = await q(`SELECT id, asset, amount, value_usdt, equity_before_usdt, detected_at, cycle_id, source, note FROM live_cash_flows WHERE account_id=$1 ORDER BY id`, [a.id]);
      const orders = await q(`SELECT id, cycle_id, client_order_id, purpose, symbol, side, price, quantity, status, exchange_status, dispatch_pending, not_found_count, send_outcome, sign_timestamp, recv_window_ms, watch, resolution_basis, executed_qty, cumm_quote_qty, reason, last_error, created_at, resolved_at FROM live_orders WHERE account_id=$1 AND (${OPEN_LIVE_ORDER} OR id IN (SELECT id FROM live_orders WHERE account_id=$1 ORDER BY id DESC LIMIT 40)) ORDER BY id DESC`, [a.id]);
      const fills = await q(`SELECT symbol, side, price, qty, quote_qty, commission, commission_asset, commission_usdt, traded_at FROM live_fills WHERE account_id=$1 ORDER BY id DESC LIMIT 40`, [a.id]);
      const [fees] = await q(`SELECT COALESCE(sum(commission_usdt),0) usdt, count(*)::int n FROM live_fills WHERE account_id=$1`, [a.id]);
      const equity = await q(`SELECT ts, equity_usdt, btc_share, net_contributions FROM live_equity WHERE account_id=$1 AND ts > now() - interval '30 days' ORDER BY ts`, [a.id]);
      const missed = await q(`SELECT started_at, n FROM live_cycles c, jsonb_array_elements_text(c.notes) n WHERE account_id=$1 AND n LIKE 'missed interval%' ORDER BY started_at DESC LIMIT 10`, [a.id]);
      const groups = Object.values(
        flows.reduce((m: Record<string, { equityBefore: number; value: number }>, f) => {
          const k = String(f.cycle_id);
          m[k] ??= { equityBefore: f.equity_before_usdt ?? 0, value: 0 };
          m[k].value += f.value_usdt ?? 0;
          return m;
        }, {}),
      );
      const last = equity[equity.length - 1];
      const contributions = flows.reduce((s, f) => s + (f.value_usdt ?? 0), 0);
      // Balances AFTER the last cycle's orders: the ledger (reconciled with Binance), priced and classified as that cycle saw them.
      const ledger = await q(`SELECT asset, qty FROM live_ledger WHERE account_id=$1 AND qty <> 0 ORDER BY asset`, [a.id]);
      const seen = new Map<string, { status: string; note: string; priceUsdt: number | null; managed: boolean }>((cycle?.holdings ?? []).map((h: { asset: string; status: string; note: string; priceUsdt: number | null; managed: boolean }) => [h.asset, h]));
      const nowAssets = ledger.map((l) => {
        const h = seen.get(l.asset);
        const px = l.asset === 'USDT' ? 1 : h?.priceUsdt ?? null;
        return { asset: l.asset, qty: l.qty, priceUsdt: px, valueUsdt: px === null ? null : l.qty * px, status: h?.status ?? 'unpriced', note: h?.note ?? '', managed: h?.managed ?? true };
      });
      const managed = nowAssets.filter((x) => x.managed && x.valueUsdt !== null && !['unsupported', 'unmanaged', 'locked'].includes(x.status));
      const nowEquity = cycle ? managed.reduce((s2, x) => s2 + (x.valueUsdt ?? 0), 0) : null;
      const nowBtc = managed.find((x) => x.asset === 'BTC')?.valueUsdt ?? 0;
      const conversions = orders.filter((o) => o.purpose === 'conversion');
      const lots = await q(`SELECT id, strategy_id, level, status, entry_time, entry_price, qty_net, cost_usdt, sold_qty, proceeds_usdt, exit_time, exit_target_pct, realized_pnl, note FROM live_ladder_lots WHERE account_id=$1 ORDER BY (status='OPEN') DESC, id DESC LIMIT 30`, [a.id]);
      const [ladder] = await q(`SELECT strategy_id, reference, reference_at, armed, decided_bar, pending IS NOT NULL AS pending FROM live_ladder_state WHERE account_id=$1`, [a.id]);
      const ex = a.environment === 'sim' ? null : this.live.exchangeFor(a.environment);
      // Presence and source only, never a value. (Test fixtures may supply a minimal service without a store.)
      const conn = a.environment === 'sim' || typeof this.live.credentialStatus !== 'function' ? null : this.live.credentialStatus(a.environment as CredEnv);
      out.push({
        id: a.id, name: a.name, environment: a.environment, strategyId: a.strategy_id, scope: a.scope, allowlist: a.allowlist, state: a.dispatch_pending && a.state !== 'active' ? a.state === 'paused' ? 'pause pending' : 'disable pending' : a.state,
        activatedAt: a.activated_at, pauseReason: a.pause_reason, limits: a.limits, lastCycleAt: a.last_cycle_at,
        credentials: a.environment === 'sim' ? 'simulator' : ex && 'error' in ex ? `not usable: ${ex.error}` : ex?.hasCredentials ? (conn ? credentialLabel(conn) : 'credentials loaded (server only)') : 'no credentials configured',
        connection: conn,
        holdings: holdingsView(a, config.live.cycleMs),
        productionGate: a.environment !== 'production' ? null : config.live.productionEnabled ? 'LIVE_PRODUCTION_ENABLED=true' : 'LIVE_PRODUCTION_ENABLED is off: no production order can be sent; holdings are still read (read-only)',
        cycle: cycle && {
          id: cycle.id, at: cycle.started_at, status: cycle.status, waitingFor: cycle.waiting_for, notes: cycle.notes, targetShare: cycle.target_share, actualShare: cycle.actual_share,
          equityUsdt: cycle.equity_usdt, asOfDailyClose: cycle.as_of_daily_close, holdings: cycle.holdings, plan: cycle.plan,
        },
        now: { assets: nowAssets, equityUsdt: nowEquity, btcShare: nowEquity ? nowBtc / nowEquity : null },
        performance: {
          equityUsdt: nowEquity ?? last?.equity_usdt ?? null, netContributionsUsdt: contributions, tradingPnlUsdt: nowEquity !== null ? nowEquity - contributions : null,
          timeWeightedReturn: nowEquity !== null ? timeWeightedReturn(groups, nowEquity) : null, feesUsdt: Number(fees.usdt), fills: fees.n,
        },
        flows, orders, conversions, fills, equity, missedIntervals: missed, preflight: a.last_preflight,
        strategy: liveStrategyCatalog().find((x) => x.id === a.strategy_id) ?? null, lots, ladder: ladder ?? null,
      });
    }
    return { productionEnabled: config.live.productionEnabled, paperMode: config.mode, cycleMs: config.live.cycleMs, lastTickAt: this.live.lastTickAt, accounts: out };
  }

  private async acct(id: number): Promise<LiveAccountRow> {
    const a = (await this.db.pool.query(`SELECT * FROM live_accounts WHERE id=$1`, [id])).rows[0];
    if (!a) throw new BadRequestException('no such account');
    return a;
  }

  /** Read-only views for the Spot-like Live tab (database only; no exchange call). */
  @Get(':id/state')
  async state(@Param('id', ParseIntPipe) id: number) {
    return liveStateView(this.db.pool, await this.acct(id));
  }

  @Get(':id/equity')
  async equity(@Param('id', ParseIntPipe) id: number, @Query('range') range?: string) {
    return liveEquityView(this.db.pool, (await this.acct(id)).id, range ?? 'all');
  }

  @Get(':id/feed')
  async feed(@Param('id', ParseIntPipe) id: number) {
    const a = await this.acct(id);
    return liveFeedView(this.db.pool, a.id, a.name);
  }

  @Get(':id/fills')
  async fills(@Param('id', ParseIntPipe) id: number) {
    return liveFillsView(this.db.pool, (await this.acct(id)).id);
  }

  @Post(':id/pause')
  async pause(@Param('id', ParseIntPipe) id: number, @Body() body: { reason?: string }, @Req() req: Request) {
    localOnly(req);
    const state = await setLivePause(this.db.pool, id, true, body?.reason || 'paused from the dashboard');
    return { ok: true, state };
  }

  @Post(':id/resume')
  async resume(@Param('id', ParseIntPipe) id: number, @Req() req: Request) {
    localOnly(req);
    // Trading on a Binance account starts only through Start trading, which re-checks the key's permissions and the
    // production gate at the moment of the click (POST /api/live/connection/:id/start).
    if ((await this.acct(id)).environment !== 'sim') throw new BadRequestException('use Start trading on the connection card (it re-checks the key permissions and the production gate)');
    await setLivePause(this.db.pool, id, false, '').catch((e) => {
      throw new BadRequestException((e as Error).message);
    });
    return { ok: true };
  }

  @Post(':id/preflight')
  async runPreflight(@Param('id', ParseIntPipe) id: number, @Req() req: Request) {
    localOnly(req);
    const a: LiveAccountRow = (await this.db.pool.query(`SELECT * FROM live_accounts WHERE id=$1`, [id])).rows[0];
    if (!a) throw new BadRequestException('no such account');
    const ex = this.live.exchangeFor(a.environment);
    if ('error' in ex) return { ok: false, problems: [ex.error] };
    return preflight(this.db.pool, ex, a);
  }
}
