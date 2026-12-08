import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Param, ParseIntPipe, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { randomBytes, timingSafeEqual } from 'crypto';
import { config } from '../config';
import { DbService } from '../db/db.service';
import { changeLiveStrategy, createLiveAccount } from './accounts';
import { holdingsFrom, holdingsView, recordHoldings, recordHoldingsError, syncHoldings } from './holdings';
import { startCheck, startTrading, stopTrading } from './trading-control';
import { LIVE_STRATEGIES, liveStrategyCatalog } from './allocation';
import { credentialsFromValues } from './binance-spot';
import { CRED_ENVS, CredEnv, CredentialInput, restFor, varName } from './credential-store';
import { LiveService } from './live.controller';
import { OPEN_LIVE_ORDER } from './order-safety';
import { connectionCheck } from './preflight';

/**
 * Binance connection management for the dashboard (docs/LIVE.md §5). The dashboard has no login, so these endpoints are
 * an operator interface on loopback only: the TCP connection must be to and from this machine, not forwarded by a proxy,
 * addressed to a loopback host name (no DNS rebinding), and state-changing requests need a same-origin Origin header
 * and the per-process CSRF token from GET (unreadable cross-origin: no CORS). Request bodies are never logged; no
 * response contains a saved secret.
 */

const LOOPBACK_ADDR = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/;
const CSRF = randomBytes(32).toString('hex');

export function operatorOnly(req: Request, mutating: boolean) {
  if (!LOOPBACK_ADDR.has(req.socket.remoteAddress ?? '') || !LOOPBACK_ADDR.has(req.socket.localAddress ?? '')) {
    throw new ForbiddenException('connection management is available only on this machine (http://127.0.0.1)');
  }
  if (req.headers['x-forwarded-for'] || req.headers.forwarded || req.headers['x-real-ip']) throw new ForbiddenException('proxied requests cannot manage credentials');
  const host = req.headers.host ?? '';
  if (!LOOPBACK_HOST.test(host)) throw new ForbiddenException('open the dashboard as http://127.0.0.1:PORT or http://localhost:PORT to manage credentials');
  if (!mutating) return;
  let origin: URL;
  try {
    origin = new URL(String(req.headers.origin ?? ''));
  } catch {
    throw new ForbiddenException('missing Origin header');
  }
  if (origin.protocol !== 'http:' || origin.host !== host) throw new ForbiddenException('cross-origin request refused');
  const t = Buffer.from(String(req.headers['x-csrf-token'] ?? ''));
  if (t.length !== CSRF.length || !timingSafeEqual(t, Buffer.from(CSRF))) throw new ForbiddenException('missing or stale CSRF token: reload the page');
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw new BadRequestException('JSON body required');
}

interface ConnBody {
  environment?: string;
  kind?: string;
  apiKey?: string;
  apiSecret?: string;
  privateKey?: string;
  name?: string;
  strategyId?: string;
}

function parseInput(b: ConnBody): { env: CredEnv; input: CredentialInput } {
  const env = b?.environment as CredEnv;
  if (!CRED_ENVS.includes(env)) throw new BadRequestException('environment must be testnet or production');
  if (b.kind !== 'HMAC' && b.kind !== 'Ed25519') throw new BadRequestException('credential type must be HMAC or Ed25519');
  const input: CredentialInput = { kind: b.kind, apiKey: String(b.apiKey ?? ''), apiSecret: b.kind === 'HMAC' ? String(b.apiSecret ?? '') : undefined, privateKey: b.kind === 'Ed25519' ? String(b.privateKey ?? '') : undefined };
  try {
    credentialsFromValues(input);
  } catch (e) {
    throw new BadRequestException((e as Error).message); // describes the format, never the value
  }
  return { env, input };
}

/**
 * The one signed check behind both "Test connection" and "Save": a fresh client per call, so the clock offset is
 * measured against this environment's own GET /api/v3/time right before the signed GET /api/v3/account, and every
 * signed request takes a new integer-millisecond timestamp when it is built (nothing is reused across requests).
 */
export const checkEnteredCredentials = (env: CredEnv, input: CredentialInput) => connectionCheck(restFor(env, credentialsFromValues(input)), env);

@Controller('api/live/connection')
export class LiveConnectionController {
  constructor(private readonly db: DbService, private readonly live: LiveService) {}

  @Get()
  status(@Req() req: Request) {
    operatorOnly(req, false);
    return {
      csrfToken: CSRF,
      envFile: this.live.store.path,
      productionEnabled: config.live.productionEnabled,
      testnetEndpoint: config.live.testnetBaseUrl ? `local simulator (${config.live.testnetBaseUrl})` : 'https://testnet.binance.vision',
      strategies: liveStrategyCatalog(),
      environments: Object.fromEntries(CRED_ENVS.map((e) => [e, { ...this.live.credentialStatus(e), variables: ['API_KEY', 'API_SECRET', 'PRIVATE_KEY'].map((f) => varName(e, f)) }])),
    };
  }

  /** Signed read-only check of the ENTERED credentials. Persists nothing, sends no order, changes no state. */
  @Post('test')
  @HttpCode(200)
  async test(@Body() body: ConnBody, @Req() req: Request) {
    operatorOnly(req, true);
    const { env, input } = parseInput(body);
    const chk = await checkEnteredCredentials(env, input);
    return { ok: chk.ok, environment: env, problems: chk.problems, warnings: chk.warnings, permissions: chk.report.permissions ?? null, holdings: chk.account && holdingsFrom(chk.account.balances), access: chk.access, at: new Date().toISOString() };
  }

  /**
   * Validates the entered credentials, stores them in the backend .env and creates the environment's account PAUSED
   * (or keeps the existing one). Idempotent: a retried or double-clicked save returns the same account. Never starts
   * trading and never touches LIVE_PRODUCTION_ENABLED.
   */
  @Post('save')
  @HttpCode(200)
  async save(@Body() body: ConnBody, @Req() req: Request) {
    operatorOnly(req, true);
    const { env, input } = parseInput(body);
    const name = String(body.name ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(name)) throw new BadRequestException('account label: 1-40 letters, digits, - or _');
    const strategyId = String(body.strategyId ?? '');
    if (!LIVE_STRATEGIES.includes(strategyId)) throw new BadRequestException(`strategy must be one of ${LIVE_STRATEGIES.join(', ')}`);
    const pool = this.db.pool;
    const result = await this.live.exclusive(async () => {
      const existing = (await pool.query(`SELECT * FROM live_accounts WHERE environment=$1 AND state <> 'disabled'`, [env])).rows[0];
      if (existing && (existing.name !== name || existing.strategy_id !== strategyId)) {
        throw new ConflictException(`${env} already has the account "${existing.name}" (${existing.strategy_id}). One account per environment: keep its label and strategy to replace its credentials.`);
      }
      if (!existing && (await pool.query(`SELECT 1 FROM live_accounts WHERE name=$1`, [name])).rowCount) throw new ConflictException(`the label "${name}" is already used by another (disabled) account`);
      const status = this.live.credentialStatus(env);
      if (status.conflict) throw new ConflictException(status.conflict);
      const same = this.live.store.matches(env, input);
      if (!same) {
        const open = (await pool.query(`SELECT o.client_order_id, a.name FROM live_orders o JOIN live_accounts a ON a.id=o.account_id WHERE a.environment=$1 AND (${OPEN_LIVE_ORDER.replace(/dispatch_pending|status/g, 'o.$&')} OR o.watch) LIMIT 5`, [env])).rows;
        if (open.length) {
          throw new ConflictException(`credentials not replaced: ${open.map((o) => `${o.name} order ${o.client_order_id}`).join(', ')} still need${open.length > 1 ? '' : 's'} reconciliation with the current ${env} credentials (docs/LIVE.md §7).`);
        }
      }
      const chk = await checkEnteredCredentials(env, input);
      if (!chk.ok) return { ok: false as const, problems: chk.problems, warnings: chk.warnings };
      if (!same) {
        await this.live.store.save(env, input);
        this.live.reloadCredentials(env);
      }
      let id = existing ? Number(existing.id) : null;
      let created = false;
      if (id === null) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          id = await createLiveAccount(client as never, { name, environment: env, strategyId });
          await client.query(`UPDATE live_accounts SET state='paused', pause_reason='connected from the dashboard; trading not started', paused_at=now(), updated_at=now() WHERE id=$1`, [id]);
          await client.query('COMMIT');
          created = true;
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        } finally {
          client.release();
        }
      }
      const connection = { kind: 'connection', at: new Date().toISOString(), ok: true, readOnly: true, problems: [], warnings: chk.warnings, permissions: chk.report.permissions ?? null };
      await pool.query(`UPDATE live_accounts SET last_preflight=$2 WHERE id=$1`, [id, JSON.stringify(connection)]);
      // The holdings this check just read are shown at once (no second request); later syncs keep them current.
      await recordHoldings(pool, id!, chk.account!, chk.access!);
      await this.db.event('info', 'live_connection', `${env} credentials ${same ? 'unchanged' : 'saved to the backend .env'} (${input.kind}); account ${name} ${created ? 'created PAUSED' : `kept ${existing.state}`}`);
      return { ok: true as const, accountId: id, created, credentialsChanged: !same, warnings: chk.warnings, holdings: holdingsFrom(chk.account!.balances), access: chk.access };
    });
    if (result.ok) void this.live.tick().catch(() => undefined); // first read-only sync now instead of at the next interval
    return result;
  }

  /** Selects any registered Spot strategy for the account; the account is left (or put) PAUSED. */
  @Post(':id/strategy')
  @HttpCode(200)
  async strategy(@Param('id', ParseIntPipe) id: number, @Body() body: { strategyId?: string }, @Req() req: Request) {
    operatorOnly(req, true);
    const strategyId = String(body?.strategyId ?? '');
    if (!LIVE_STRATEGIES.includes(strategyId)) throw new BadRequestException(`strategy must be one of ${LIVE_STRATEGIES.join(', ')}`);
    const r = await this.live.exclusive(() => changeLiveStrategy(this.db.pool, id, strategyId).catch((e) => {
      throw new ConflictException((e as Error).message);
    }));
    // The engine reads the account row (strategy included) at the start of every cycle: no cached selection to drop.
    void this.live.tick().catch(() => undefined);
    return { ok: true, ...r };
  }

  /** Read-only sync of the account's Spot holdings (signed GET /api/v3/account only). Works while paused. */
  @Post(':id/refresh')
  @HttpCode(200)
  async refresh(@Param('id', ParseIntPipe) id: number, @Req() req: Request) {
    operatorOnly(req, true);
    const a = (await this.db.pool.query(`SELECT * FROM live_accounts WHERE id=$1`, [id])).rows[0];
    if (!a) throw new BadRequestException('no such account');
    if (a.environment !== 'testnet' && a.environment !== 'production') throw new BadRequestException('simulator accounts are not synced from the dashboard');
    const ex = this.live.exchangeFor(a.environment);
    const r = 'error' in ex ? { ok: false, error: ex.error } : await syncHoldings(this.db.pool, ex, id, a.environment);
    if ('error' in ex) await recordHoldingsError(this.db.pool, id, ex.error);
    const row = (await this.db.pool.query(`SELECT * FROM live_accounts WHERE id=$1`, [id])).rows[0];
    return { ...r, holdings: holdingsView(row, config.live.cycleMs) };
  }

  /** What Start would do, and why it is unavailable if it is. Read-only (account, key permissions, market data). */
  @Get(':id/start-check')
  async startCheck(@Param('id', ParseIntPipe) id: number, @Req() req: Request) {
    operatorOnly(req, false);
    return startCheck(this.db.pool, this.live, id).catch((e) => {
      throw new BadRequestException((e as Error).message);
    });
  }

  /**
   * Start trading: the one explicit action that lets the scheduler send orders for the selected strategy, on testnet or
   * production. All checks are re-run on the server now; production also needs LIVE_PRODUCTION_ENABLED=true and, the
   * first time, the typed activation phrase.
   */
  @Post(':id/start')
  @HttpCode(200)
  async start(@Param('id', ParseIntPipe) id: number, @Body() body: { confirm?: string }, @Req() req: Request) {
    operatorOnly(req, true);
    const r = await this.live.exclusive(() => startTrading(this.db.pool, this.live, id, body?.confirm === undefined ? undefined : String(body.confirm)).catch((e) => {
      throw new BadRequestException((e as Error).message);
    }));
    void this.live.tick().catch(() => undefined);
    return { ok: true, state: r.state };
  }

  /**
   * Stop trading: persistent pause. Sells nothing; the connection, holdings and reconciliation of earlier orders stay.
   * Not queued behind a running cycle: the pause is written at once, and a dispatch granted before it is reported as
   * "pause pending" until it is resolved.
   */
  @Post(':id/stop')
  @HttpCode(200)
  async stop(@Param('id', ParseIntPipe) id: number, @Req() req: Request) {
    operatorOnly(req, true);
    const state = await stopTrading(this.db.pool, id).catch((e) => {
      throw new BadRequestException((e as Error).message);
    });
    return { ok: true, state };
  }
}
