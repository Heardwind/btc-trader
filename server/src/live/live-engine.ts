import { Pool, PoolClient } from 'pg';
import { Bar, HOUR_MS } from '../strategy/types';
import { DAY_MS } from '../strategy/daily';
import { latestDailyCloseBar, standingTarget, StandingTarget } from './allocation';
import { ExchangeRejected, ExchangeUnknown, OrderState, SpotExchange, Trade } from './exchange';
import { parseSymbol, SymbolRules } from './filters';
import { Holding, Leg, Plan, planAllocation, priceUsdt, Ticker } from './live-planner';

/**
 * Autonomous execution for ONE live account controlled by ONE strategy (docs/LIVE.md). Cycles of one account are
 * serialized across processes by a Postgres advisory lock held for the whole cycle; a second worker gets BUSY.
 * Each cycle:
 *   1. reconcile every order whose outcome is not final with Binance (query by clientOrderId, then myTrades);
 *      while any outcome is unknown, nothing else happens: no flow detection, no new order;
 *   2. read balances; any change our own fills do not explain is an external cash flow (deposit / withdrawal),
 *      recorded once, never as trading profit;
 *   3. compute the strategy's standing target from the latest completed daily close (the current valid target —
 *      missed closes are recorded, stale trades are never replayed);
 *   4. plan conversions + rebalance against the live exchange filters and risk limits;
 *   5. for each leg: persist the intent; then, holding a share lock on the account row (so Pause/Disable cannot commit
 *      while a request is in flight) and only if the account may still trade, mark SUBMITTING durably, send with a
 *      unique clientOrderId, and record the result. An order is final locally only when its booked trades add up to
 *      Binance's executed quantity (otherwise RECONCILING).
 */

export interface LiveLimits {
  maxExposure: number; // cap on the BTC share
  dailyLossLimitPct: number; // trading loss today (deposits excluded) that blocks further BTC buys
  maxSlippageBps: number; // IOC limit price distance from the touch
  maxOrderUsdt: number | null; // optional cap per order
}
export const DEFAULT_LIMITS: LiveLimits = { maxExposure: 1, dailyLossLimitPct: 10, maxSlippageBps: 25, maxOrderUsdt: null };

export interface LiveAccountRow {
  id: number;
  name: string;
  environment: 'sim' | 'testnet' | 'production';
  strategy_id: string;
  scope: 'dedicated' | 'allowlist';
  allowlist: string[];
  state: 'disabled' | 'active' | 'paused';
  activated_at: Date | null;
  pause_reason: string | null;
  limits: Partial<LiveLimits>;
  last_daily_close_done: Date | null;
  rebalance_pending: boolean;
  last_cycle_at: Date | null;
  last_preflight?: unknown;
}

export interface CycleResult {
  cycleId: number;
  status: string;
  waitingFor: string | null;
  plan: Plan | null;
  target: StandingTarget | null;
  orders: { clientOrderId: string; status: string; executedQty: number }[];
  flows: { asset: string; amount: number; valueUsdt: number | null }[];
  notes: string[];
}

const FINAL = ['FILLED', 'CANCELED', 'EXPIRED', 'EXPIRED_IN_MATCH', 'REJECTED', 'NOT_ACCEPTED', 'NOT_SENT'];
const OPEN = ['INTENT', 'SUBMITTING', 'NEW', 'PARTIALLY_FILLED', 'UNKNOWN', 'RECONCILING'];
const QTY_EPS = 1e-9;
/** pg_advisory_lock(LOCK_NS, accountId): one cycle per live account at a time, across all processes. */
const LOCK_NS = 0x4c495645; // 'LIVE'
/** An order id unknown to Binance is declared never accepted only after this long AND this many lookups. */
const UNKNOWN_GRACE_MS = 10 * 60_000;
const MIN_NOT_FOUND_LOOKUPS = 3;

export class LiveEngine {
  readonly now: () => number;
  constructor(
    private readonly pool: Pool,
    private readonly ex: SpotExchange,
    readonly accountId: number,
    private readonly opts: {
      loadBars: (from: number, to: number) => Promise<Bar[]>;
      now?: () => number;
      recvWindowMs?: number;
      /** Production orders additionally need LIVE_PRODUCTION_ENABLED=true; testnet/sim need only state=active. */
      productionEnabled?: boolean;
      log?: (msg: string) => void;
      /** Test seam: awaited immediately before an order is dispatched to the exchange. No effect when unset. */
      hooks?: { beforeDispatch?: (clientOrderId: string, leg: Leg) => Promise<void> };
    },
  ) {
    this.now = opts.now ?? (() => Date.now());
  }

  private log(m: string) {
    this.opts.log?.(m);
  }

  async account(): Promise<LiveAccountRow> {
    return (await this.pool.query(`SELECT * FROM live_accounts WHERE id=$1`, [this.accountId])).rows[0];
  }

  limits(a: LiveAccountRow): LiveLimits {
    return { ...DEFAULT_LIMITS, ...(a.limits ?? {}) };
  }

  private canSendOrders(a: LiveAccountRow): string | null {
    if (a.state === 'disabled') return 'live trading is disabled for this account';
    if (a.state === 'paused') return `paused${a.pause_reason ? `: ${a.pause_reason}` : ''}`;
    if (a.environment === 'production' && !this.opts.productionEnabled) return 'production trading is not enabled on this server (LIVE_PRODUCTION_ENABLED is not true)';
    if (a.environment === 'production' && !a.activated_at) return 'production account has not been activated';
    if (!this.ex.hasCredentials) return 'no API key configured for this environment';
    return null;
  }

  // ------------------------------------------------------------------------------------------ cycle

  /** One cycle, or BUSY if another worker (in any process) is running one for this account. */
  async cycle(trigger: string): Promise<CycleResult> {
    const lock = await this.pool.connect();
    let held = false;
    let broken = false;
    // A dropped connection while checked out must not crash the process; the lock is then gone, and the dispatch
    // gate (which runs on this connection) refuses to send.
    const onError = (e: Error) => {
      broken = true;
      this.log(`[live ${this.accountId}] cycle-lock connection lost: ${e.message}`);
    };
    lock.on('error', onError);
    try {
      held = (await lock.query(`SELECT pg_try_advisory_lock($1, $2) AS ok`, [LOCK_NS, this.accountId])).rows[0].ok;
      if (!held) return { cycleId: 0, status: 'BUSY', waitingFor: 'another worker is running a cycle for this account', plan: null, target: null, orders: [], flows: [], notes: [] };
      return await this.runCycle(trigger, lock);
    } finally {
      if (held) await lock.query(`SELECT pg_advisory_unlock($1, $2)`, [LOCK_NS, this.accountId]).catch(() => (broken = true));
      lock.removeListener('error', onError);
      lock.release(broken || undefined);
    }
  }

  private async runCycle(trigger: string, lock: PoolClient): Promise<CycleResult> {
    const a = await this.account();
    const notes: string[] = [];
    const now = this.now();
    const c = await this.pool.query(`INSERT INTO live_cycles (account_id, trigger, started_at) VALUES ($1,$2,$3) RETURNING id`, [a.id, trigger, new Date(now)]);
    const cycleId = Number(c.rows[0].id);
    const res: CycleResult = { cycleId, status: 'RUNNING', waitingFor: null, plan: null, target: null, orders: [], flows: [], notes };
    const finish = async (status: string, waitingFor: string | null, extra: Record<string, unknown> = {}) => {
      res.status = status;
      res.waitingFor = waitingFor;
      await this.pool.query(
        `UPDATE live_cycles SET finished_at=$2, status=$3, waiting_for=$4, notes=$5, plan=$6, holdings=$7, target_share=$8, actual_share=$9, equity_usdt=$10, as_of_daily_close=$11 WHERE id=$1`,
        [cycleId, new Date(this.now()), status, waitingFor, JSON.stringify(notes), res.plan ? JSON.stringify({ legs: res.plan.legs, skipped: res.plan.skipped }) : null,
          res.plan ? JSON.stringify(res.plan.assets) : null, res.plan?.targetShare ?? null, res.plan?.currentShare ?? null, res.plan?.equityUsdt ?? null,
          res.target ? new Date(res.target.asOfDailyClose) : null],
      );
      await this.pool.query(`UPDATE live_accounts SET last_cycle_at=$2, updated_at=now() WHERE id=$1`, [a.id, new Date(now)]);
      return { ...res, ...extra };
    };

    // Missed interval (power or network outage, process stopped): recorded, never replayed.
    if (a.last_cycle_at) {
      const gap = now - new Date(a.last_cycle_at).getTime();
      if (gap > 5 * 60_000) {
        const closes = Math.floor(latestDailyCloseBar(now) / DAY_MS) - Math.floor(latestDailyCloseBar(new Date(a.last_cycle_at).getTime()) / DAY_MS);
        notes.push(`missed interval: no cycle from ${new Date(a.last_cycle_at).toISOString()} to ${new Date(now).toISOString()} (${Math.round(gap / 60_000)} min, ${closes} daily close(s)); acting on the current valid target only`);
        await this.event(a, 'warn', 'live_missed_interval', notes[notes.length - 1]);
      }
    }
    if (a.state === 'disabled') return finish('DISABLED', 'activation (live trading is disabled for this account)');
    if (!this.ex.hasCredentials) return finish('BLOCKED', `an API key file for ${a.environment} on the server (see docs/LIVE.md); nothing private can be read without it`);

    await this.ex.serverTime().catch(() => undefined);
    // 1. Orders first.
    const unresolved = await this.reconcileOrders(a, notes);
    if (unresolved.length) {
      return finish('WAITING', `Binance to confirm the outcome of ${unresolved.join(', ')} before anything else is done`);
    }

    // 2. Balances and external cash flows.
    let acct;
    try {
      acct = await this.ex.account();
    } catch (e) {
      notes.push(`account read failed: ${(e as Error).message}`);
      return finish('ERROR', 'the Binance account endpoint (read failed; retrying next cycle)');
    }
    const holdings: Holding[] = acct.balances.map((b) => ({ asset: b.asset, free: b.free, locked: b.locked }));
    const { rules, tickers, avgPrices } = await this.marketFor(holdings.map((h) => h.asset));
    res.flows = await this.detectFlows(a, cycleId, holdings, rules, tickers, notes);

    // 3. Target as of the latest completed daily close.
    const dc = latestDailyCloseBar(now);
    const bars = await this.opts.loadBars(dc - 2600 * HOUR_MS, dc + HOUR_MS);
    const target = standingTarget(a.strategy_id, bars, dc);
    res.target = target;
    const dataLate = !bars.some((b) => b.openTime === dc);
    if (dataLate) notes.push(`market data for the ${new Date(dc + HOUR_MS).toISOString().slice(0, 16)} UTC daily close not stored yet`);

    // 4. Plan.
    const lim = this.limits(a);
    const fresh = await this.account();
    const newClose = !fresh.last_daily_close_done || new Date(fresh.last_daily_close_done).getTime() < dc;
    const pending = fresh.rebalance_pending;
    const rebalance = target.share !== null && (target.band === 0 || newClose || pending);
    const minGap = pending || target.band === 0 ? 0 : target.band;
    const buyBlocked = await this.dailyLossBlock(a, lim, holdings, rules, tickers);
    const plan = planAllocation({
      holdings, scope: a.scope, allowlist: a.allowlist, rules, tickers, avgPrices, targetShare: target.share, rebalance, minGap,
      maxExposure: lim.maxExposure, feeRate: acct.takerCommission, maxSlippageBps: lim.maxSlippageBps, buyBlocked,
    });
    if (lim.maxOrderUsdt !== null) {
      for (const l of plan.legs.filter((x) => x.estNotionalUsdt > lim.maxOrderUsdt!)) plan.skipped.push({ what: `${l.side} ${l.symbol}`, reason: `order of ${l.estNotionalUsdt.toFixed(2)} USDT exceeds the ${lim.maxOrderUsdt} USDT per-order limit` });
      plan.legs = plan.legs.filter((x) => x.estNotionalUsdt <= lim.maxOrderUsdt!);
    }
    res.plan = plan;
    await this.recordEquity(a, plan);

    const blocked = this.canSendOrders(a);
    if (blocked) {
      return finish(a.state === 'paused' ? 'PAUSED' : 'BLOCKED', plan.legs.length ? `${blocked} — ${plan.legs.length} order(s) planned, not sent` : plan.waitingFor ?? blocked);
    }

    // 5. Execute.
    let allDone = true;
    let notSent: string | null = null;
    for (const [k, leg] of plan.legs.entries()) {
      const o = await this.placeOrder(a, cycleId, k, leg, lock);
      res.orders.push(o);
      if (o.status === 'NOT_SENT') {
        allDone = false;
        notSent = o.reason ?? 'not dispatched';
        notes.push(`order ${o.clientOrderId} not dispatched: ${notSent}; remaining legs deferred`);
        break;
      }
      if (o.status === 'UNKNOWN' || o.status === 'RECONCILING') {
        allDone = false;
        notes.push(`order ${o.clientOrderId} ${o.status === 'UNKNOWN' ? 'outcome unknown' : 'executed, trades not all listed yet'}; remaining legs deferred`);
        break;
      }
      if (leg.purpose === 'rebalance' && o.status !== 'FILLED') allDone = false; // partial / expired / rejected: finish next cycle
    }
    if (rebalance) {
      const done = allDone && !plan.legs.some((l) => l.purpose === 'conversion' && res.orders.find((o) => o.status !== 'FILLED'));
      await this.pool.query(
        `UPDATE live_accounts SET last_daily_close_done = GREATEST(COALESCE(last_daily_close_done, $2), $2), rebalance_pending=$3 WHERE id=$1`,
        [a.id, new Date(dc), !done],
      );
    }
    if (notSent) return finish(/paused/.test(notSent) ? 'PAUSED' : 'BLOCKED', `${notSent} — order(s) planned, not sent`);
    const legsWithConversions = plan.legs.some((l) => l.purpose === 'conversion');
    const unknown = res.orders.find((o) => o.status === 'UNKNOWN' || o.status === 'RECONCILING');
    const waiting = unknown
      ? `Binance to confirm the outcome of ${unknown.clientOrderId} (no response; it may or may not have been accepted)`
      : res.orders.length
      ? legsWithConversions ? 'conversion proceeds to settle; the next cycle invests them' : allDone ? null : 'the next cycle to finish the remaining part of the rebalance'
      : plan.waitingFor ?? (target.share === null ? target.reason : this.idleReason(plan, target, dc, rebalance));
    return finish('DONE', waiting);
  }

  private idleReason(plan: Plan, target: StandingTarget, dc: number, rebalance: boolean) {
    const next = new Date(dc + DAY_MS + HOUR_MS).toISOString().slice(0, 16);
    const cur = plan.currentShare === null ? '—' : `${(plan.currentShare * 100).toFixed(1)} %`;
    const tgt = `${((plan.targetShare ?? 0) * 100).toFixed(1)} %`;
    if (rebalance) return `the next daily close (${next} UTC): BTC share ${cur} is at the ${tgt} target within one minimum order`;
    return `the next daily close (${next} UTC): this strategy rebalances only at a daily close (band ${(target.band * 100).toFixed(0)} points) or after a deposit; BTC share ${cur}, target ${tgt}`;
  }

  // ------------------------------------------------------------------------------------------ market data

  async marketFor(assets: string[]) {
    const all = await this.ex.allSymbols();
    const want = new Set<string>(['BTCUSDT']);
    for (const x of assets) for (const s of [`${x}USDT`, `USDT${x}`, `${x}BTC`, `BTC${x}`]) want.add(s);
    const rules = new Map<string, SymbolRules>();
    for (const s of all) if (want.has(s.symbol) && s.status === 'TRADING') rules.set(s.symbol, parseSymbol(s));
    const tickers = new Map<string, Ticker>();
    for (const t of await this.ex.bookTickers([...rules.keys()])) if (t.bid > 0 && t.ask > 0) tickers.set(t.symbol, { bid: t.bid, ask: t.ask });
    for (const k of [...rules.keys()]) if (!tickers.has(k)) rules.delete(k); // no live book: not a usable route
    const avgPrices = new Map<string, number>();
    for (const k of rules.keys()) avgPrices.set(k, await this.ex.avgPrice(k).catch(() => (tickers.get(k)!.bid + tickers.get(k)!.ask) / 2));
    return { rules, tickers, avgPrices };
  }

  // ------------------------------------------------------------------------------------------ cash flows

  private managed(a: LiveAccountRow, asset: string) {
    return a.scope === 'dedicated' || a.allowlist.includes(asset) || asset === 'BTC' || asset === 'USDT';
  }

  /**
   * Expected balance of each managed asset = ledger (last reconciled balance + our own fills since). Any difference
   * is external: deposit (> 0) or withdrawal / transfer out (< 0). Recorded once; the ledger then equals the actual
   * balance, so the same deposit can never be counted twice. Runs only when no order outcome is open.
   */
  private async detectFlows(a: LiveAccountRow, cycleId: number, holdings: Holding[], rules: Map<string, SymbolRules>, tickers: Map<string, Ticker>, notes: string[]) {
    const ledger = new Map<string, number>((await this.pool.query(`SELECT asset, qty FROM live_ledger WHERE account_id=$1`, [a.id])).rows.map((r) => [r.asset, r.qty]));
    const first = (await this.pool.query(`SELECT count(*)::int n FROM live_cash_flows WHERE account_id=$1`, [a.id])).rows[0].n === 0 && ledger.size === 0;
    const actual = new Map<string, number>(holdings.filter((h) => this.managed(a, h.asset)).map((h) => [h.asset, h.free + h.locked]));
    const assets = new Set([...ledger.keys(), ...actual.keys()]);
    const equityNow = [...actual.entries()].reduce((s, [k, q]) => s + q * (priceUsdt(k, rules, tickers) ?? 0), 0);
    const flows: CycleResult['flows'] = [];
    for (const asset of assets) {
      const diff = (actual.get(asset) ?? 0) - (ledger.get(asset) ?? 0);
      if (Math.abs(diff) <= QTY_EPS * Math.max(1, Math.abs(ledger.get(asset) ?? 0))) continue;
      const px = priceUsdt(asset, rules, tickers);
      const value = px === null ? null : diff * px;
      flows.push({ asset, amount: diff, valueUsdt: value });
    }
    if (!flows.length && first) {
      // Reconciled once with nothing to record (e.g. a zero-balance start): later increases are deposits.
      for (const asset of ['BTC', 'USDT']) await this.pool.query(`INSERT INTO live_ledger (account_id, asset, qty) VALUES ($1,$2,0) ON CONFLICT DO NOTHING`, [a.id, asset]);
    }
    if (flows.length) {
      const flowValue = flows.reduce((s, f) => s + (f.valueUsdt ?? 0), 0);
      await this.tx(async (c) => {
        for (const f of flows) {
          await c.query(
            `INSERT INTO live_cash_flows (account_id, asset, amount, value_usdt, equity_before_usdt, detected_at, cycle_id, source, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [a.id, f.asset, f.amount, f.valueUsdt, equityNow - flowValue, new Date(this.now()), cycleId, first ? 'initial' : 'balance-reconciliation',
              first ? 'holdings when the account was first reconciled (starting contribution)' : f.amount > 0 ? 'deposit (balance increase not explained by our fills)' : 'withdrawal or transfer out (balance decrease not explained by our fills)'],
          );
        }
        for (const asset of assets) {
          await c.query(`INSERT INTO live_ledger (account_id, asset, qty, updated_at) VALUES ($1,$2,$3,now()) ON CONFLICT (account_id, asset) DO UPDATE SET qty=$3, updated_at=now()`, [a.id, asset, actual.get(asset) ?? 0]);
        }
        await c.query(`UPDATE live_accounts SET rebalance_pending=true WHERE id=$1`, [a.id]);
      });
      for (const f of flows) notes.push(`${first ? 'starting balance' : f.amount > 0 ? 'deposit' : 'withdrawal'}: ${f.amount} ${f.asset}${f.valueUsdt !== null ? ` (${f.valueUsdt.toFixed(2)} USDT)` : ' (no price route)'}`);
      await this.event(a, 'info', 'live_cash_flow', notes.slice(-flows.length).join('; '));
    }
    return flows;
  }

  // ------------------------------------------------------------------------------------------ orders

  /** Resolve every order whose outcome is not final. Returns client ids still unknown. */
  async reconcileOrders(a: LiveAccountRow, notes: string[]): Promise<string[]> {
    const rows = (await this.pool.query(`SELECT * FROM live_orders WHERE account_id=$1 AND status = ANY($2) ORDER BY id`, [a.id, OPEN])).rows;
    const still: string[] = [];
    const window = (this.opts.recvWindowMs ?? 5000) + 60_000;
    for (const o of rows) {
      if (o.status === 'INTENT') {
        // Written but never marked SUBMITTING: the request was never sent.
        await this.pool.query(`UPDATE live_orders SET status='NOT_SENT', resolved_at=now(), updated_at=now(), last_error='process stopped before sending' WHERE id=$1`, [o.id]);
        notes.push(`order ${o.client_order_id} was never sent (stopped before submission)`);
        continue;
      }
      let st: OrderState | null;
      try {
        st = await this.ex.queryOrder(o.symbol, o.client_order_id);
      } catch (e) {
        still.push(o.client_order_id);
        notes.push(`query ${o.client_order_id} failed: ${(e as Error).message}`);
        continue;
      }
      if (st) {
        const local = await this.applyOrderState(a, o.id, st, null);
        notes.push(`reconciled ${o.client_order_id}: Binance status ${st.status}, executed ${st.executedQty}${local === 'RECONCILING' ? ' (trades not all listed yet; waiting)' : ''}`);
        if (!FINAL.includes(local)) still.push(o.client_order_id);
        continue;
      }
      const lookups = Number(o.not_found_count ?? 0) + 1;
      await this.pool.query(`UPDATE live_orders SET not_found_count=$2, updated_at=now() WHERE id=$1`, [o.id, lookups]);
      const age = this.now() - new Date(o.submitted_at).getTime();
      if (o.exchange_order_id === null && age > Math.max(window, UNKNOWN_GRACE_MS) && lookups >= MIN_NOT_FOUND_LOOKUPS) {
        // Binance rejects a request older than recvWindow before the matching engine; an id it still does not know
        // after a long grace period and repeated lookups was never accepted. A lookup can lag acceptance, so one miss
        // (or a short wait) is never enough, and an order Binance has shown us once is never written off.
        await this.pool.query(`UPDATE live_orders SET status='NOT_ACCEPTED', resolved_at=now(), updated_at=now(), last_error=$2 WHERE id=$1`, [o.id, `Binance has no order ${o.client_order_id} ${Math.round(age / 1000)} s after submission (${lookups} lookups, recvWindow ${this.opts.recvWindowMs ?? 5000} ms): never accepted`]);
        notes.push(`order ${o.client_order_id} confirmed never accepted`);
      } else {
        still.push(o.client_order_id);
        notes.push(`order ${o.client_order_id} not visible on Binance yet (lookup ${lookups}, ${Math.round(age / 1000)} s after submission)`);
      }
    }
    return still;
  }

  private async placeOrder(a: LiveAccountRow, cycleId: number, k: number, leg: Leg, lock: PoolClient): Promise<{ clientOrderId: string; status: string; executedQty: number; reason?: string }> {
    const cid = `bt${a.id}x${cycleId}l${k}`; // unique, never reused (Binance: ^[.A-Z:/a-z0-9_-]{1,36}$)
    const ins = await this.pool.query(
      `INSERT INTO live_orders (account_id, cycle_id, client_order_id, purpose, symbol, side, type, time_in_force, price, quantity, status, reason)
       VALUES ($1,$2,$3,$4,$5,$6,'LIMIT','IOC',$7,$8,'INTENT',$9) RETURNING id`,
      [a.id, cycleId, cid, leg.purpose, leg.symbol, leg.side, leg.price, leg.quantity, leg.why],
    );
    const id = Number(ins.rows[0].id);
    await this.opts.hooks?.beforeDispatch?.(cid, leg);
    // Dispatch gate, on the session that holds the cycle lock (if that session is gone, nothing is sent): a share lock
    // on the account row makes Pause / Disable wait until this request has returned, and the state is re-read under
    // that lock, so once Pause has committed no order can be dispatched.
    let blocked: string | null = null;
    let st: OrderState | null = null;
    let failure: unknown = null;
    await lock.query('BEGIN');
    try {
      const cur: LiveAccountRow = (await lock.query(`SELECT * FROM live_accounts WHERE id=$1 FOR SHARE`, [a.id])).rows[0];
      blocked = this.canSendOrders(cur);
      if (!blocked) {
        // Durable before the request leaves: after a crash this row is SUBMITTING and is reconciled, never resent.
        await this.pool.query(`UPDATE live_orders SET status='SUBMITTING', submitted_at=$2, updated_at=now() WHERE id=$1`, [id, new Date(this.now())]);
        try {
          st = await this.ex.newOrder({ symbol: leg.symbol, side: leg.side, type: 'LIMIT', timeInForce: 'IOC', quantity: leg.quantity, price: leg.price, newClientOrderId: cid });
        } catch (e) {
          failure = e;
        }
      }
    } finally {
      await lock.query('COMMIT');
    }
    if (blocked) {
      await this.pool.query(`UPDATE live_orders SET status='NOT_SENT', resolved_at=now(), updated_at=now(), last_error=$2 WHERE id=$1`, [id, `not dispatched: ${blocked}`]);
      return { clientOrderId: cid, status: 'NOT_SENT', executedQty: 0, reason: blocked };
    }
    try {
      if (failure) throw failure;
      const local = await this.applyOrderState(a, id, st!, st!.fills ?? null);
      this.log(`[${a.name}] ${leg.side} ${leg.quantity} ${leg.symbol} @ ≤${leg.price}: ${st!.status}, executed ${st!.executedQty}`);
      const status = local === 'RECONCILING' ? 'RECONCILING' : st!.status === 'EXPIRED' && st!.executedQty > 0 ? 'PARTIALLY_FILLED_EXPIRED' : st!.status;
      return { clientOrderId: cid, status, executedQty: st!.executedQty };
    } catch (e) {
      if (e instanceof ExchangeRejected) {
        await this.pool.query(`UPDATE live_orders SET status='REJECTED', last_error=$2, resolved_at=now(), updated_at=now() WHERE id=$1`, [id, e.message]);
        await this.event(a, 'warn', 'live_order_rejected', `${cid} ${leg.side} ${leg.symbol}: ${e.message}`);
        return { clientOrderId: cid, status: 'REJECTED', executedQty: 0 };
      }
      const msg = e instanceof ExchangeUnknown ? e.message : `unexpected: ${(e as Error).message}`;
      await this.pool.query(`UPDATE live_orders SET status='UNKNOWN', last_error=$2, updated_at=now() WHERE id=$1`, [id, msg]);
      await this.event(a, 'warn', 'live_order_unknown', `${cid}: ${msg}; no new order until Binance confirms its outcome`);
      return { clientOrderId: cid, status: 'UNKNOWN', executedQty: 0 };
    }
  }

  /**
   * Update an order from Binance's view and book its trades (deduplicated by trade id; the order response and the
   * trade list are merged). Returns the LOCAL status: Binance's status once the booked trades add up to the executed
   * quantity, otherwise RECONCILING (kept open: the cycle waits, detects no cash flow and sends nothing).
   */
  private async applyOrderState(a: LiveAccountRow, orderRowId: number, st: OrderState, responseFills: OrderState['fills'] | null): Promise<string> {
    const final = FINAL.includes(st.status);
    let trades: Trade[] = [];
    if (final && st.executedQty > 0) {
      const fromResponse: Trade[] = (responseFills ?? []).map((f) => ({ symbol: st.symbol, id: f.tradeId, orderId: st.orderId, price: f.price, qty: f.qty, quoteQty: f.price * f.qty, commission: f.commission, commissionAsset: f.commissionAsset, time: st.time ?? this.now(), isBuyer: st.side === 'BUY' }));
      const listed = (await this.ex.myTrades(st.symbol, st.orderId).catch(() => [] as Trade[])).filter((t) => t.orderId === st.orderId);
      const byId = new Map<number, Trade>();
      for (const t of [...fromResponse, ...listed]) byId.set(t.id, t);
      trades = [...byId.values()];
    }
    const rules = (await this.ex.exchangeInfo([st.symbol])).map(parseSymbol)[0];
    // USDT value of the fee asset (USDT, the pair's quote such as USDC, BTC, or BNB): mid of <asset>USDT now.
    const feeAssets = [...new Set(trades.map((t) => t.commissionAsset).filter((x) => x && x !== 'USDT'))];
    const feePx = new Map<string, number>([['USDT', 1]]);
    if (feeAssets.length) {
      const books = await this.ex.bookTickers(feeAssets.map((x) => `${x}USDT`)).catch(() => []);
      for (const b of books) feePx.set(b.symbol.replace(/USDT$/, ''), (b.bid + b.ask) / 2);
    }
    return this.tx(async (c) => {
      for (const t of trades) await this.recordTrade(c, a, orderRowId, st.side, t, rules, feePx);
      const booked = Number((await c.query(`SELECT COALESCE(sum(qty),0) q FROM live_fills WHERE order_id=$1`, [orderRowId])).rows[0].q);
      const complete = Math.abs(booked - st.executedQty) <= QTY_EPS * Math.max(1, st.executedQty);
      const local = final && !complete ? 'RECONCILING' : st.status;
      const resolved = final && complete;
      await c.query(
        `UPDATE live_orders SET status=$2, exchange_status=$7, exchange_order_id=$3, executed_qty=$4, cumm_quote_qty=$5, not_found_count=0, updated_at=now(),
                resolved_at=CASE WHEN $6 THEN now() ELSE resolved_at END, last_error=COALESCE($8, last_error) WHERE id=$1`,
        [orderRowId, local, st.orderId, st.executedQty, st.cummulativeQuoteQty, resolved, st.status,
          local === 'RECONCILING' ? `Binance: ${st.status}, executed ${st.executedQty}; ${booked} booked from the trade list so far` : null],
      );
      return local;
    });
  }

  private async recordTrade(c: PoolClient, a: LiveAccountRow, orderRowId: number, side: 'BUY' | 'SELL', t: Trade, r: SymbolRules, feePx: Map<string, number>) {
    const px = feePx.get(t.commissionAsset);
    const commissionUsdt = t.commission === 0 ? 0 : px === undefined ? null : t.commission * px;
    const ins = await c.query(
      `INSERT INTO live_fills (account_id, order_id, symbol, trade_id, side, price, qty, quote_qty, commission, commission_asset, commission_usdt, traded_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (account_id, symbol, trade_id) DO NOTHING RETURNING id`,
      [a.id, orderRowId, t.symbol, t.id, side, t.price, t.qty, t.quoteQty, t.commission, t.commissionAsset, commissionUsdt, new Date(t.time)],
    );
    if (!ins.rowCount) return; // duplicate event: already applied
    const add = async (asset: string, d: number) =>
      c.query(`INSERT INTO live_ledger (account_id, asset, qty, updated_at) VALUES ($1,$2,$3,now()) ON CONFLICT (account_id, asset) DO UPDATE SET qty = live_ledger.qty + $3, updated_at=now()`, [a.id, asset, d]);
    await add(r.baseAsset, side === 'BUY' ? t.qty : -t.qty);
    await add(r.quoteAsset, side === 'BUY' ? -t.quoteQty : t.quoteQty);
    await add(t.commissionAsset, -t.commission);
  }

  // ------------------------------------------------------------------------------------------ risk + accounting

  /** Trading loss since 00:00 UTC (deposits/withdrawals removed) at or above the limit blocks BTC buys. */
  private async dailyLossBlock(a: LiveAccountRow, lim: LiveLimits, holdings: Holding[], rules: Map<string, SymbolRules>, tickers: Map<string, Ticker>): Promise<string | null> {
    const dayStart = Math.floor(this.now() / DAY_MS) * DAY_MS;
    const ref = (await this.pool.query(`SELECT equity_usdt, net_contributions FROM live_equity WHERE account_id=$1 AND ts >= $2 ORDER BY ts LIMIT 1`, [a.id, new Date(dayStart)])).rows[0];
    if (!ref || ref.equity_usdt <= 0) return null;
    const contrib = (await this.pool.query(`SELECT COALESCE(sum(value_usdt),0) v FROM live_cash_flows WHERE account_id=$1`, [a.id])).rows[0].v;
    const eq = holdings.filter((h) => this.managed(a, h.asset)).reduce((s, h) => s + (h.free + h.locked) * (priceUsdt(h.asset, rules, tickers) ?? 0), 0);
    const loss = (ref.equity_usdt + (contrib - ref.net_contributions) - eq) / (ref.equity_usdt + (contrib - ref.net_contributions));
    return loss * 100 >= lim.dailyLossLimitPct ? `daily trading loss ${(loss * 100).toFixed(2)} % reached the ${lim.dailyLossLimitPct} % limit (buys blocked until 00:00 UTC)` : null;
  }

  private async recordEquity(a: LiveAccountRow, plan: Plan) {
    const contrib = (await this.pool.query(`SELECT COALESCE(sum(value_usdt),0) v FROM live_cash_flows WHERE account_id=$1`, [a.id])).rows[0].v;
    const ts = new Date(Math.floor(this.now() / 60_000) * 60_000);
    await this.pool.query(
      `INSERT INTO live_equity (account_id, ts, equity_usdt, btc_share, net_contributions) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (account_id, ts) DO UPDATE SET equity_usdt=$3, btc_share=$4, net_contributions=$5`,
      [a.id, ts, plan.equityUsdt, plan.currentShare, contrib],
    );
  }

  private async event(a: LiveAccountRow, level: 'info' | 'warn' | 'error', kind: string, message: string) {
    this.log(`[${a.name}] ${message}`);
    await this.pool.query(`INSERT INTO system_events (level, kind, message, data) VALUES ($1,$2,$3,$4)`, [level, kind, `[live ${a.name}] ${message}`, JSON.stringify({ accountId: a.id })]).catch(() => undefined);
  }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }
}
