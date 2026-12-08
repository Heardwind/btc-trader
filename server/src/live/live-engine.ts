import { Pool, PoolClient } from 'pg';
import { Bar, HOUR_MS } from '../strategy/types';
import { DAY_MS } from '../strategy/daily';
import { config } from '../config';
import { getLadder, isLadder } from '../strategy/registry';
import { latestDailyCloseBar, liveLookbackHours, standingTarget, StandingTarget } from './allocation';
import { ladderBarsReady, ladderLegs, ladderRow, openLots, rowState, saveLadderRow, syncLadderLots } from './live-ladder';
import { AccountInfo, ExchangeNotSent, ExchangeRejected, ExchangeUnknown, OrderState, SpotExchange, Trade } from './exchange';
import { parseSymbol, SymbolRules } from './filters';
import { LIVE_LOCK_NS, OPEN_LIVE_ORDER, liveTransaction } from './order-safety';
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
 *   5. grant dispatch durably under the account row lock before calling the exchange once. The grant
 *      remains visible after session loss, so Pause cannot claim completion while dispatch is uncertain.
 *      Exchange status and fills are reconciled separately from the dispatch grant.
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
  // Dashboard holdings snapshot (live/holdings.ts, migration 013).
  holdings?: import('./holdings').HoldingRow[] | null;
  holdings_synced_at?: Date | null;
  holdings_error?: string | null;
  holdings_error_at?: Date | null;
  trading_access?: import('./holdings').TradingAccess | null;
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
const QTY_EPS = 1e-9;
/** Allowance for Binance's own +1 s timestamp tolerance when deciding that a dispatch window has closed. */
const DISPATCH_CLOCK_MARGIN_MS = 1000;
const iso = (ms: number) => new Date(ms).toISOString();

export class LiveEngine {
  readonly now: () => number;
  constructor(
    private readonly pool: Pool,
    private readonly ex: SpotExchange,
    readonly accountId: number,
    private readonly opts: {
      loadBars: (from: number, to: number) => Promise<Bar[]>;
      now?: () => number;
      /** recvWindow signed into each order; with the fixed timestamp it bounds when Binance can still accept it. */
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

  async account(db: Pool | PoolClient = this.pool): Promise<LiveAccountRow> {
    return (await db.query(`SELECT * FROM live_accounts WHERE id=$1`, [this.accountId])).rows[0];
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
    // Every cycle write uses this session. Once it is gone, later SQL cannot commit on behalf of this cycle.
    const onError = (e: Error) => {
      broken = true;
      this.log(`[live ${this.accountId}] cycle-lock connection lost: ${e.message}`);
    };
    lock.on('error', onError);
    try {
      held = (await lock.query(`SELECT pg_try_advisory_lock($1, $2) AS ok`, [LIVE_LOCK_NS, this.accountId])).rows[0].ok;
      if (!held) return { cycleId: 0, status: 'BUSY', waitingFor: 'another worker is running a cycle for this account', plan: null, target: null, orders: [], flows: [], notes: [] };
      return await this.runCycle(trigger, lock, () => broken);
    } finally {
      if (held) await lock.query(`SELECT pg_advisory_unlock($1, $2)`, [LIVE_LOCK_NS, this.accountId]).catch(() => (broken = true));
      lock.removeListener('error', onError);
      lock.release(broken || undefined);
    }
  }

  private async runCycle(trigger: string, lock: PoolClient, connectionLost: () => boolean): Promise<CycleResult> {
    const a = await this.account(lock);
    const notes: string[] = [];
    const now = this.now();
    const c = await lock.query(`INSERT INTO live_cycles (account_id, trigger, started_at) VALUES ($1,$2,$3) RETURNING id`, [a.id, trigger, new Date(now)]);
    const cycleId = Number(c.rows[0].id);
    const res: CycleResult = { cycleId, status: 'RUNNING', waitingFor: null, plan: null, target: null, orders: [], flows: [], notes };
    const finish = async (status: string, waitingFor: string | null, extra: Record<string, unknown> = {}) => {
      res.status = status;
      res.waitingFor = waitingFor;
      await lock.query(
        `UPDATE live_cycles SET finished_at=$2, status=$3, waiting_for=$4, notes=$5, plan=$6, holdings=$7, target_share=$8, actual_share=$9, equity_usdt=$10, as_of_daily_close=$11 WHERE id=$1`,
        [cycleId, new Date(this.now()), status, waitingFor, JSON.stringify(notes), res.plan ? JSON.stringify({ legs: res.plan.legs, skipped: res.plan.skipped }) : null,
          res.plan ? JSON.stringify(res.plan.assets) : null, res.plan?.targetShare ?? null, res.plan?.currentShare ?? null, res.plan?.equityUsdt ?? null,
          res.target ? new Date(res.target.asOfDailyClose) : null],
      );
      await lock.query(`UPDATE live_accounts SET last_cycle_at=$2, updated_at=now() WHERE id=$1`, [a.id, new Date(now)]);
      return { ...res, ...extra };
    };

    // Missed interval (power or network outage, process stopped): recorded, never replayed.
    if (a.last_cycle_at) {
      const gap = now - new Date(a.last_cycle_at).getTime();
      if (gap > 5 * 60_000) {
        const closes = Math.floor(latestDailyCloseBar(now) / DAY_MS) - Math.floor(latestDailyCloseBar(new Date(a.last_cycle_at).getTime()) / DAY_MS);
        notes.push(`missed interval: no cycle from ${new Date(a.last_cycle_at).toISOString()} to ${new Date(now).toISOString()} (${Math.round(gap / 60_000)} min, ${closes} daily close(s)); acting on the current valid target only`);
        await this.event(lock, a, 'warn', 'live_missed_interval', notes[notes.length - 1]);
      }
    }
    if (!this.ex.hasCredentials) return finish('BLOCKED', `an API key file for ${a.environment} on the server (see docs/LIVE.md); nothing private can be read without it`);

    const serverNow = await this.ex.serverTime().catch(() => undefined);
    // 1. Orders first.
    const unresolved = await this.reconcileOrders(lock, a, notes, serverNow);
    if (unresolved.length) {
      return finish('WAITING', unresolved.join('; '));
    }

    if (a.state === 'disabled') return finish('DISABLED', 'trading disabled; outstanding orders reconciled');

    // All accounts in an environment use the same exchange credentials. A disabled account can
    // still hold an outstanding order against the same balances.
    const prior = await this.outstandingOtherAccount(lock, a.id, a.environment);
    if (prior) return finish('WAITING', `${prior}: another account in this environment has an unresolved order`);

    // Orders released without being seen on Binance keep being looked up; a late one is booked before balances.
    const late = await this.checkWatched(lock, a, notes);
    if (late) return finish('WAITING', late);

    // 2. Balances and external cash flows.
    let acct;
    try {
      acct = await this.ex.account();
    } catch (e) {
      notes.push(`account read failed: ${(e as Error).message}`);
      return finish('ERROR', 'the Binance account endpoint (read failed; retrying next cycle)');
    }
    const holdings: Holding[] = acct.balances.map((b) => ({ asset: b.asset, free: b.free, locked: b.locked }));
    // A snapshot that may predate our own booked fills is never compared with the ledger, never classified as a
    // cash flow and never used to size an order.
    const stale = await this.balanceEvidence(lock, a, acct, holdings);
    if (stale) {
      notes.push(stale);
      return finish('WAITING', stale);
    }
    const { rules, tickers, avgPrices } = await this.marketFor(holdings.map((h) => h.asset));
    res.flows = await this.detectFlows(lock, a, cycleId, holdings, rules, tickers, notes);

    // H4 lot ladders decide per hourly bar from their lots, not from a target share.
    if (isLadder(a.strategy_id)) return this.ladderStep({ lock, a, cycleId, res, finish, notes, acct, holdings, rules, tickers, avgPrices, connectionLost, now });

    // 3. Target as of the latest completed daily close.
    const dc = latestDailyCloseBar(now);
    const bars = await this.opts.loadBars(dc - liveLookbackHours(a.strategy_id) * HOUR_MS, dc + HOUR_MS);
    const target = standingTarget(a.strategy_id, bars, dc);
    res.target = target;
    const dataLate = !bars.some((b) => b.openTime === dc);
    if (dataLate) notes.push(`market data for the ${new Date(dc + HOUR_MS).toISOString().slice(0, 16)} UTC daily close not stored yet`);

    // 4. Plan.
    const lim = this.limits(a);
    const fresh = await this.account(lock);
    const newClose = !fresh.last_daily_close_done || new Date(fresh.last_daily_close_done).getTime() < dc;
    const pending = fresh.rebalance_pending;
    const rebalance = target.share !== null && (target.band === 0 || newClose || pending);
    const minGap = pending || target.band === 0 ? 0 : target.band;
    const buyBlocked = await this.dailyLossBlock(lock, a, lim, holdings, rules, tickers);
    const plan = planAllocation({
      holdings, scope: a.scope, allowlist: a.allowlist, rules, tickers, avgPrices, targetShare: target.share, rebalance, minGap,
      maxExposure: lim.maxExposure, feeRate: acct.takerCommission, maxSlippageBps: lim.maxSlippageBps, buyBlocked,
    });
    if (lim.maxOrderUsdt !== null) {
      for (const l of plan.legs.filter((x) => x.estNotionalUsdt > lim.maxOrderUsdt!)) plan.skipped.push({ what: `${l.side} ${l.symbol}`, reason: `order of ${l.estNotionalUsdt.toFixed(2)} USDT exceeds the ${lim.maxOrderUsdt} USDT per-order limit` });
      plan.legs = plan.legs.filter((x) => x.estNotionalUsdt <= lim.maxOrderUsdt!);
    }
    res.plan = plan;
    await this.recordEquity(lock, a, plan);

    const blocked = this.canSendOrders(a);
    if (blocked) {
      return finish(a.state === 'paused' ? 'PAUSED' : 'BLOCKED', plan.legs.length ? `${blocked} — ${plan.legs.length} order(s) planned, not sent` : plan.waitingFor ?? blocked);
    }

    // 5. Execute.
    let allDone = true;
    let notSent: string | null = null;
    for (const [k, leg] of plan.legs.entries()) {
      const o = await this.placeOrder(a, cycleId, k, leg, lock, connectionLost);
      res.orders.push(o);
      if (o.status === 'NOT_SENT') {
        allDone = false;
        notSent = o.reason ?? 'not dispatched';
        notes.push(`order ${o.clientOrderId} not dispatched: ${notSent}; remaining legs deferred`);
        break;
      }
      if (!FINAL.includes(o.status) && o.status !== 'PARTIALLY_FILLED_EXPIRED') {
        allDone = false;
        notes.push(`order ${o.clientOrderId} ${'waiting for a final order status and all fills'}; remaining legs deferred`);
        break;
      }
      if (leg.purpose === 'rebalance' && o.status !== 'FILLED') allDone = false; // partial / expired / rejected: finish next cycle
    }
    if (rebalance) {
      const done = allDone && !plan.legs.some((l) => l.purpose === 'conversion' && res.orders.find((o) => o.status !== 'FILLED'));
      await lock.query(
        `UPDATE live_accounts SET last_daily_close_done = GREATEST(COALESCE(last_daily_close_done, $2), $2), rebalance_pending=$3 WHERE id=$1`,
        [a.id, new Date(dc), !done],
      );
    }
    if (notSent) return finish(/paused/.test(notSent) ? 'PAUSED' : 'BLOCKED', `${notSent} — order(s) planned, not sent`);
    const legsWithConversions = plan.legs.some((l) => l.purpose === 'conversion');
    const unknown = res.orders.find((o) => !FINAL.includes(o.status) && o.status !== 'PARTIALLY_FILLED_EXPIRED');
    const waiting = unknown
      ? `Waiting for ${unknown.clientOrderId}: ${unknown.status}, order outcome or fills unresolved`
      : res.orders.length
      ? legsWithConversions ? 'conversion proceeds to settle; the next cycle invests them' : allDone ? null : 'the next cycle to finish the remaining part of the rebalance'
      : plan.waitingFor ?? (target.share === null ? target.reason : this.idleReason(plan, target, dc, rebalance));
    return finish('DONE', waiting);
  }

  /** One H4 ladder step (see live-ladder.ts): settle a finished decision, then decide the latest closed hourly bar. */
  private async ladderStep(x: {
    lock: PoolClient; a: LiveAccountRow; cycleId: number; res: CycleResult; notes: string[]; acct: AccountInfo; holdings: Holding[];
    rules: Map<string, SymbolRules>; tickers: Map<string, Ticker>; avgPrices: Map<string, number>; connectionLost: () => boolean; now: number;
    finish: (status: string, waitingFor: string | null) => Promise<CycleResult>;
  }): Promise<CycleResult> {
    const { lock, a, res, notes, finish } = x;
    const s = getLadder(a.strategy_id);
    const tag = s.name.split(' ')[0];
    const btc = x.rules.get('BTCUSDT');
    const tk = x.tickers.get('BTCUSDT');
    if (!btc || !tk) return finish('WAITING', 'BTCUSDT market data (no trading symbol or book)');
    const lim = this.limits(a);
    await syncLadderLots(lock, a.id, a.strategy_id, btc);
    let row = await ladderRow(lock, a.id);
    if (row && row.strategy_id !== a.strategy_id) row = null; // a different ladder was selected: its state starts fresh
    const barsFor = (bar: number) => this.opts.loadBars(bar - (s.lookback - 1) * HOUR_MS, bar + HOUR_MS);
    if (row?.pending) {
      // The previous decision's orders are all final (reconcileOrders returned nothing open): settle it now.
      const st = s.settle(row.pending.state, await barsFor(row.pending.bar), await openLots(lock, a.id));
      await saveLadderRow(lock, a.id, a.strategy_id, st, null, null);
      row = await ladderRow(lock, a.id);
    }
    const plan = planAllocation({
      holdings: x.holdings, scope: a.scope, allowlist: a.allowlist, rules: x.rules, tickers: x.tickers, avgPrices: x.avgPrices, targetShare: null, rebalance: false, minGap: 0,
      maxExposure: lim.maxExposure, feeRate: x.acct.takerCommission, maxSlippageBps: lim.maxSlippageBps, buyBlocked: null,
    });
    plan.legs = []; // ladders trade BTCUSDT lots only; other assets are left as they are
    plan.targetShare = null; // a ladder has no target share (its lots decide)
    plan.targetBtcValueUsdt = null;
    plan.skipped = [];
    plan.waitingFor = null;
    res.plan = plan;
    await this.recordEquity(lock, a, plan);

    const lots = await openLots(lock, a.id);
    const usdtFree = x.holdings.find((h) => h.asset === 'USDT')?.free ?? 0;
    const btcHeld = x.holdings.filter((h) => h.asset === 'BTC').reduce((q, h) => q + h.free + h.locked, 0);
    const lot = s.ladder.lotUsdt;
    const small = usdtFree < lot ? `${lot} USDT free for a lot: every ${tag} lot is ${lot} USDT (registered parameter, not scaled); the account has ${usdtFree.toFixed(2)} USDT free, so no lot can be bought${lots.length ? `; ${lots.length} open lot(s) still sell at their targets` : ''}` : null;
    const hb = Math.floor(x.now / HOUR_MS) * HOUR_MS - HOUR_MS; // latest closed hourly bar
    const closeIso = new Date(hb + HOUR_MS).toISOString().slice(0, 16);
    const lotsText = lots.length ? `${lots.length} open lot(s): ${lots.map((l) => `L${l.level} ${l.qtyNet.toFixed(8)} BTC @ ${l.entryPrice.toFixed(2)}`).join(', ')}` : 'no open lot';
    if (row?.decided_bar && new Date(row.decided_bar).getTime() >= hb) {
      const idle = this.canSendOrders(a);
      const next = `the next hourly close (${new Date(hb + 2 * HOUR_MS).toISOString().slice(0, 16)} UTC); ${lotsText}`;
      if (idle) return finish(a.state === 'paused' ? 'PAUSED' : 'BLOCKED', `${idle}; ${small ?? next}`);
      return finish('DONE', small ?? next);
    }
    const bars = await barsFor(hb);
    if (!ladderBarsReady(s, bars, hb)) return finish('WAITING', `the BTCUSDT 1h candle closing ${closeIso} UTC (not stored yet); no ladder decision without it`);
    const spreadBps = ((tk.ask - tk.bid) / ((tk.ask + tk.bid) / 2)) * 1e4;
    const costs = { feeBps: x.acct.takerCommission * 1e4, slipBps: spreadBps / 2 + config.extraSlippageBps };
    const r = s.evaluate({ bars, lots, state: rowState(row), usdt: usdtFree, btc: btcHeld, maxExposure: lim.maxExposure, costs });
    const buyBlocked = await this.dailyLossBlock(lock, a, lim, x.holdings, x.rules, x.tickers);
    const { legs, skipped } = ladderLegs(s, r, lots, btc, tk, x.avgPrices.get('BTCUSDT') ?? null, lim.maxSlippageBps, x.acct.takerCommission, buyBlocked, lim.maxOrderUsdt);
    plan.legs = legs;
    plan.skipped = skipped;
    notes.push(`${tag} decision at the ${closeIso} UTC close: ${r.reason}`);
    if (skipped.length) notes.push(`not sent: ${skipped.map((k) => `${k.what}: ${k.reason}`).join('; ')}`);
    const blocked = this.canSendOrders(a);
    if (blocked || !legs.length) {
      // This bar is decided; no fill happened, so the state settles on the current lots (the strategy's own rule).
      await saveLadderRow(lock, a.id, a.strategy_id, s.settle(r.state, bars, lots), hb, null);
      if (blocked) return finish(a.state === 'paused' ? 'PAUSED' : 'BLOCKED', legs.length ? `${blocked} — ${legs.length} ladder order(s) planned, not sent` : small ?? `${blocked}; ${r.reason}`);
      return finish('DONE', small && !lots.length ? small : skipped.length ? skipped.map((k) => `${k.what}: ${k.reason}`).join('; ') : `the next hourly close; ${r.reason}`);
    }
    await saveLadderRow(lock, a.id, a.strategy_id, rowState(row), hb, { bar: hb, state: r.state });
    let waiting: string | null = null;
    for (const [k, leg] of legs.entries()) {
      const o = await this.placeOrder(a, x.cycleId, k, leg, lock, x.connectionLost);
      res.orders.push(o);
      if (o.status === 'NOT_SENT') {
        waiting = `${o.reason ?? 'not dispatched'} — remaining ladder orders not sent`;
        break;
      }
      if (!FINAL.includes(o.status) && o.status !== 'PARTIALLY_FILLED_EXPIRED') {
        waiting = `Waiting for ${o.clientOrderId}: ${o.status}, order outcome or fills unresolved; the ladder decision settles once it is final`;
        break;
      }
    }
    await syncLadderLots(lock, a.id, a.strategy_id, btc);
    if (!waiting) {
      await saveLadderRow(lock, a.id, a.strategy_id, s.settle(r.state, bars, await openLots(lock, a.id)), hb, null);
    }
    return finish('DONE', waiting ?? `the next hourly close; ${(await openLots(lock, a.id)).length} open lot(s)`);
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
  private async detectFlows(lock: PoolClient, a: LiveAccountRow, cycleId: number, holdings: Holding[], rules: Map<string, SymbolRules>, tickers: Map<string, Ticker>, notes: string[]) {
    const ledger = new Map<string, number>((await lock.query(`SELECT asset, qty FROM live_ledger WHERE account_id=$1`, [a.id])).rows.map((r) => [r.asset, r.qty]));
    const first = (await lock.query(`SELECT count(*)::int n FROM live_cash_flows WHERE account_id=$1`, [a.id])).rows[0].n === 0 && ledger.size === 0;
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
      for (const asset of ['BTC', 'USDT']) await lock.query(`INSERT INTO live_ledger (account_id, asset, qty) VALUES ($1,$2,0) ON CONFLICT DO NOTHING`, [a.id, asset]);
    }
    if (flows.length) {
      const flowValue = flows.reduce((s, f) => s + (f.valueUsdt ?? 0), 0);
      await liveTransaction(lock, async () => {
        const c = lock;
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
      await this.event(lock, a, 'info', 'live_cash_flow', notes.slice(-flows.length).join('; '));
    }
    return flows;
  }

  // ------------------------------------------------------------------------------------------ orders

  /** Resolve every order whose outcome is not final. Returns client ids still unknown. */
  private async reconcileOrders(lock: PoolClient, a: LiveAccountRow, notes: string[], serverNow: number | undefined): Promise<string[]> {
    const { rows } = await lock.query(`SELECT * FROM live_orders WHERE account_id=$1 AND ${OPEN_LIVE_ORDER} ORDER BY id`, [a.id]);
    const waiting: string[] = [];
    for (const order of rows) {
      const cid = order.client_order_id;
      if (order.status === 'REVIEW_REQUIRED') {
        waiting.push(`${cid}: operator review required. ${order.last_error}`);
        continue;
      }
      if (order.status === 'INTENT' && !order.dispatch_pending) {
        await lock.query(`UPDATE live_orders SET status='NOT_SENT', resolved_at=now(), updated_at=now(), last_error='no dispatch grant was issued' WHERE id=$1`, [order.id]);
        continue;
      }
      let state: OrderState | null;
      try {
        state = await this.ex.queryOrder(order.symbol, cid);
      } catch (error) {
        waiting.push(`${cid}: order lookup failed: ${(error as Error).message}`);
        continue;
      }
      if (state) {
        const local = await this.applyOrderState(lock, a, order.id, state, null);
        notes.push(`reconciled ${cid}: Binance status ${state.status}, executed ${state.executedQty}`);
        if (!FINAL.includes(local)) waiting.push(`${cid}: ${local}; waiting for final status and complete fills`);
        continue;
      }
      const lookups = Number(order.not_found_count) + 1;
      // The dispatching call has returned (its worker recorded the result), so no further send can come from it.
      await lock.query(`UPDATE live_orders SET not_found_count=LEAST(not_found_count, 2147483646)+1, updated_at=now(),
        dispatch_pending = dispatch_pending AND send_outcome IS NULL WHERE id=$1`, [order.id]);
      const verdict = nonAcceptance({ ...order, not_found_count: lookups }, serverNow);
      if (verdict.final) {
        await lock.query(
          `UPDATE live_orders SET status=$2, dispatch_pending=false, resolved_at=now(), updated_at=now(), last_error=$3, watch=$4, resolution_basis=$3 WHERE id=$1`,
          [order.id, verdict.status, verdict.basis, verdict.watch],
        );
        notes.push(`order ${cid} released as ${verdict.status}: ${verdict.basis}`);
        continue;
      }
      waiting.push(`${cid}: ${verdict.reason}`);
    }
    return waiting;
  }

  /** Look up orders released without being seen on Binance. One that appears is booked (once) under its client id. */
  private async checkWatched(lock: PoolClient, a: LiveAccountRow, notes: string[]): Promise<string | null> {
    const { rows } = await lock.query(`SELECT * FROM live_orders WHERE account_id=$1 AND watch ORDER BY id DESC LIMIT 50`, [a.id]);
    const appeared: string[] = [];
    for (const o of rows) {
      let st: OrderState | null;
      try {
        st = await this.ex.queryOrder(o.symbol, o.client_order_id);
      } catch {
        continue; // checked again next cycle
      }
      if (!st) continue;
      const local = await this.applyOrderState(lock, a, o.id, st, null);
      const msg = `order ${o.client_order_id}, recorded as ${o.status} (${o.resolution_basis}), appeared on Binance: ${st.status}, executed ${st.executedQty}; fills booked under its client id (local status ${local})`;
      await lock.query(`UPDATE live_orders SET watch=false, last_error=$2, updated_at=now() WHERE id=$1`, [o.id, msg]);
      await this.event(lock, a, 'error', 'live_late_order', msg);
      notes.push(msg);
      appeared.push(o.client_order_id);
    }
    return appeared.length ? `${appeared.join(', ')}: released earlier without exchange evidence and now shown by Binance; booked, balances are re-read next cycle` : null;
  }

  /**
   * Decide whether an account snapshot can be compared with the ledger. Returns a waiting reason, or null.
   *  - With Binance's updateTime: the snapshot must not be older than our newest booked fill (exchange trade time)
   *    nor than a snapshot already used. Otherwise it predates fills we booked: comparing it would invent a
   *    deposit/withdrawal and size an order from a balance that no longer exists.
   *  - Without updateTime: after fills not yet confirmed by a snapshot, any difference from the ledger is ambiguous
   *    (stale snapshot or cash flow). Wait until a snapshot matches the ledger or carries an updateTime.
   *  - An order released without exchange evidence (attestation) may still fill: a change in its base asset waits.
   */
  private async balanceEvidence(lock: PoolClient, a: LiveAccountRow, acct: AccountInfo, holdings: Holding[]): Promise<string | null> {
    const r = (await lock.query(
      `SELECT balance_seen_through s, balances_confirmed_through c, (SELECT max(traded_at) FROM live_fills WHERE account_id=$1) f FROM live_accounts WHERE id=$1`,
      [a.id],
    )).rows[0];
    const ms = (v: Date | null) => (v ? new Date(v).getTime() : null);
    const lastFill = ms(r.f), seen = ms(r.s), confirmed = ms(r.c);
    const diff = await this.ledgerDiff(lock, a, holdings);
    const unproven = (await lock.query(
      `SELECT client_order_id, symbol FROM live_orders WHERE account_id=$1 AND watch AND COALESCE(resolution_basis,'') NOT LIKE 'proof%'`,
      [a.id],
    )).rows;
    for (const o of unproven) {
      const base = (await this.ex.exchangeInfo([o.symbol])).map(parseSymbol)[0]?.baseAsset;
      if (base && diff.has(base)) {
        return `${o.client_order_id} was released without exchange evidence and may still fill; the ${base} balance differs from the ledger by ${diff.get(base)}. Waiting for Binance to show the order before recording a cash flow or sending an order`;
      }
    }
    const t = acct.updateTime;
    const hasT = typeof t === 'number' && Number.isFinite(t) && t > 0;
    if (hasT) {
      const need = Math.max(lastFill ?? 0, seen ?? 0);
      if (t < need) {
        const what = lastFill === need ? 'our newest booked fill' : 'a snapshot already used';
        return `stale account snapshot: its updateTime ${iso(t)} predates ${what} (${iso(need)}); waiting for a current balance. Nothing is recorded as a deposit or withdrawal and no order is sized from it`;
      }
    }
    // Balance signature of a pre-trade snapshot: every asset our unconfirmed fills touched sits exactly at its
    // pre-fill level. Checked even with a current updateTime, in case a snapshot pairs a current updateTime with
    // lagging balances. Only the full match counts (a genuine deposit of exactly one traded amount does not match);
    // a lagging snapshot that also contains a new deposit is therefore not caught here (see docs/LIVE.md §8).
    const effect = await this.unconfirmedEffect(lock, a.id, confirmed);
    if (effect.size) {
      const tol = (x: number) => 1e-8 * Math.max(1, Math.abs(x));
      const touched = [...effect.entries()].filter(([, e]) => Math.abs(e) > tol(e));
      const exact = touched.filter(([asset, e]) => Math.abs((diff.get(asset) ?? 0) + e) <= tol(e));
      if (touched.length && exact.length === touched.length) {
        return `stale account snapshot: ${exact.map(([k, e]) => `${k} is at its level before our fills (${e > 0 ? '+' : ''}${+e.toFixed(8)} not yet reflected)`).join(', ')} for fills booked up to ${lastFill === null ? '-' : iso(lastFill)}; waiting for a current balance. Nothing is recorded as a deposit or withdrawal and no order is sized from it`;
      }
    }
    if (hasT) {
      await lock.query(
        `UPDATE live_accounts SET balance_seen_through=GREATEST(COALESCE(balance_seen_through,$2),$2), balances_confirmed_through=$3 WHERE id=$1`,
        [a.id, new Date(t), lastFill === null ? null : new Date(lastFill)],
      );
      return null;
    }
    if (lastFill !== null && (confirmed === null || lastFill > confirmed)) {
      if (diff.size === 0) {
        await lock.query(`UPDATE live_accounts SET balances_confirmed_through=$2 WHERE id=$1`, [a.id, new Date(lastFill)]);
        return null;
      }
      const list = [...diff.entries()].map(([k, v]) => `${k} ${v > 0 ? '+' : ''}${v}`).join(', ');
      return `ambiguous account snapshot: no updateTime, and it differs from the ledger (${list}) after fills booked up to ${iso(lastFill)}; a stale balance cannot be told apart from a deposit or withdrawal. Waiting for a snapshot that matches the ledger or reports updateTime; nothing is recorded or sent`;
    }
    return null;
  }

  /** Net ledger effect (per asset) of fills booked after the last snapshot that confirmed fills. */
  private async unconfirmedEffect(lock: PoolClient, accountId: number, confirmed: number | null): Promise<Map<string, number>> {
    const rows = (await lock.query(
      `SELECT f.symbol, f.side, f.qty, f.quote_qty, f.commission, f.commission_asset FROM live_fills f WHERE f.account_id=$1 AND ($2::timestamptz IS NULL OR f.traded_at > $2)`,
      [accountId, confirmed === null ? null : new Date(confirmed)],
    )).rows;
    const out = new Map<string, number>();
    const add = (k: string, v: number) => out.set(k, (out.get(k) ?? 0) + v);
    const rules = new Map<string, SymbolRules>();
    for (const f of rows) {
      if (!rules.has(f.symbol)) rules.set(f.symbol, (await this.ex.exchangeInfo([f.symbol])).map(parseSymbol)[0]);
      const r = rules.get(f.symbol)!;
      add(r.baseAsset, f.side === 'BUY' ? Number(f.qty) : -Number(f.qty));
      add(r.quoteAsset, f.side === 'BUY' ? -Number(f.quote_qty) : Number(f.quote_qty));
      add(f.commission_asset, -Number(f.commission));
    }
    return out;
  }

  /** Managed balances minus the ledger, per asset, beyond rounding. */
  private async ledgerDiff(lock: PoolClient, a: LiveAccountRow, holdings: Holding[]): Promise<Map<string, number>> {
    const ledger = new Map<string, number>((await lock.query(`SELECT asset, qty FROM live_ledger WHERE account_id=$1`, [a.id])).rows.map((x) => [x.asset, Number(x.qty)]));
    const actual = new Map<string, number>(holdings.filter((h) => this.managed(a, h.asset)).map((h) => [h.asset, h.free + h.locked]));
    const out = new Map<string, number>();
    for (const asset of new Set([...ledger.keys(), ...actual.keys()])) {
      const d = (actual.get(asset) ?? 0) - (ledger.get(asset) ?? 0);
      if (Math.abs(d) > QTY_EPS * Math.max(1, Math.abs(ledger.get(asset) ?? 0))) out.set(asset, Number(d.toFixed(8)));
    }
    return out;
  }

  /** Record what the one dispatch call returned. Used when the cycle session is gone: this is an exchange fact,
   *  not a decision, and the reconciling worker acts on it. */
  private async recordSendOutcome(id: number, outcome: string) {
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        await this.pool.query(`UPDATE live_orders SET send_outcome=$2, send_outcome_at=now() WHERE id=$1 AND send_outcome IS NULL`, [id, outcome]);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    this.log(`[live ${this.accountId}] could not record the dispatch result for order ${id}: ${outcome}`);
  }

  private async outstandingOtherAccount(lock: PoolClient, id: number, environment: LiveAccountRow['environment']): Promise<string | undefined> {
    const { rows } = await lock.query(
      `SELECT client_order_id FROM live_orders WHERE account_id IN
       (SELECT id FROM live_accounts WHERE environment=$1 AND id<>$2) AND ${OPEN_LIVE_ORDER} ORDER BY id LIMIT 1`,
      [environment, id],
    );
    return rows[0]?.client_order_id;
  }

  private async placeOrder(a: LiveAccountRow, cycleId: number, k: number, leg: Leg, lock: PoolClient, connectionLost: () => boolean): Promise<{ clientOrderId: string; status: string; executedQty: number; reason?: string }> {
    const cid = `bt${a.id}x${cycleId}l${k}`;
    const ins = await lock.query(
      `INSERT INTO live_orders (account_id, cycle_id, client_order_id, purpose, symbol, side, type, time_in_force, price, quantity, status, reason, ladder_level, ladder_lot_id, ladder_target_pct)
       VALUES ($1,$2,$3,$4,$5,$6,'LIMIT','IOC',$7,$8,'INTENT',$9,$10,$11,$12) RETURNING id`,
      [a.id, cycleId, cid, leg.purpose, leg.symbol, leg.side, leg.price, leg.quantity, leg.why, leg.ladder?.level ?? null, leg.ladder?.lotId ?? null, leg.ladder?.targetPct ?? null],
    );
    const id = Number(ins.rows[0].id);
    await this.opts.hooks?.beforeDispatch?.(cid, leg);
    // The request is signed with this timestamp. Binance rejects any delivery after signTs + recvWindow, so the
    // last moment at which it can still be accepted is known before it is sent.
    const signTs = this.ex.requestTimestamp ? await this.ex.requestTimestamp() : this.now();
    const recvWindow = this.opts.recvWindowMs ?? 5000;
    // Pause updates this account row. A committed grant either precedes that update and is visible
    // to Pause, or sees the new state and declines. A disconnected worker cannot issue new grants.
    const blocked = await liveTransaction(lock, async () => {
      const cur: LiveAccountRow = (await lock.query(`SELECT * FROM live_accounts WHERE id=$1 FOR UPDATE`, [a.id])).rows[0];
      const reason = this.canSendOrders(cur);
      if (reason) return reason;
      const prior = await this.outstandingOtherAccount(lock, cur.id, cur.environment);
      if (prior) return `${prior}: another account in this environment has an unresolved order`;
      await lock.query(`UPDATE live_orders SET status='SUBMITTING', dispatch_pending=true, submitted_at=$2, sign_timestamp=$3, recv_window_ms=$4, updated_at=now() WHERE id=$1`,
        [id, new Date(this.now()), signTs, recvWindow]);
      return null;
    });
    if (blocked) {
      await lock.query(`UPDATE live_orders SET status='NOT_SENT', resolved_at=now(), updated_at=now(), last_error=$2 WHERE id=$1`, [id, `not dispatched: ${blocked}`]);
      return { clientOrderId: cid, status: 'NOT_SENT', executedQty: 0, reason: blocked };
    }
    // This check avoids a send if the disconnect was already observed. Safety does not depend
    // on observing it in time: Pause remains pending until the committed grant is resolved.
    if (connectionLost()) {
      // This worker holds the only grant for this request and will not send it: a fact the reconciler can use.
      await this.recordSendOutcome(id, 'not_sent: the dispatching worker lost its database session before sending and did not send');
      throw new Error(`Dispatch grant for ${cid} survived connection loss; reconciliation required`);
    }
    let state: OrderState | null = null;
    let failure: unknown = null;
    try {
      state = await this.ex.newOrder({ symbol: leg.symbol, side: leg.side, type: 'LIMIT', timeInForce: 'IOC', quantity: leg.quantity, price: leg.price, newClientOrderId: cid, timestamp: signTs, recvWindow });
    } catch (error) {
      failure = error;
    }
    const outcome = state ? `accepted: orderId ${state.orderId}, ${state.status}`
      : failure instanceof ExchangeRejected ? `rejected: Binance ${failure.code} ${failure.message}`
      : failure instanceof ExchangeNotSent ? `not_sent: ${failure.message}`
      : `unknown: ${(failure as Error).message}`;
    try {
      await lock.query(`UPDATE live_orders SET send_outcome=$2, send_outcome_at=now() WHERE id=$1 AND send_outcome IS NULL`, [id, outcome]);
    } catch (e) {
      await this.recordSendOutcome(id, outcome); // the cycle session is gone; keep the exchange fact
      throw e;
    }
    if (!state) {
      const error = failure as Error;
      const status = error instanceof ExchangeRejected ? 'REJECTED' : 'UNKNOWN';
      const message = error instanceof ExchangeUnknown || error instanceof ExchangeRejected || error instanceof ExchangeNotSent ? error.message : `unexpected: ${error.message}`;
      // The one invocation returned. An unknown exchange outcome still blocks the account, but
      // this worker can no longer initiate that request.
      await lock.query(`UPDATE live_orders SET status=$2, dispatch_pending=false, last_error=$3, updated_at=now(),
        resolved_at=CASE WHEN $2='REJECTED' THEN now() ELSE NULL END WHERE id=$1`, [id, status, message]);
      return { clientOrderId: cid, status, executedQty: 0 };
    }
    const local = await this.applyOrderState(lock, a, id, state, state.fills ?? null);
    const status = local === 'RECONCILING' ? local : state.status === 'EXPIRED' && state.executedQty > 0 ? 'PARTIALLY_FILLED_EXPIRED' : state.status;
    return { clientOrderId: cid, status, executedQty: state.executedQty };
  }

  /**
   * Update an order from Binance's view and book its trades (deduplicated by trade id; the order response and the
   * trade list are merged). Returns the LOCAL status: Binance's status once the booked trades add up to the executed
   * quantity, otherwise RECONCILING (kept open: the cycle waits, detects no cash flow and sends nothing).
   */
  private async applyOrderState(lock: PoolClient, a: LiveAccountRow, orderRowId: number, st: OrderState, responseFills: OrderState['fills'] | null): Promise<string> {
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
    return liveTransaction(lock, async () => {
      const c = lock;
      for (const t of trades) await this.recordTrade(c, a, orderRowId, st.side, t, rules, feePx);
      const booked = Number((await c.query(`SELECT COALESCE(sum(qty),0) q FROM live_fills WHERE order_id=$1`, [orderRowId])).rows[0].q);
      const complete = Math.abs(booked - st.executedQty) <= QTY_EPS * Math.max(1, st.executedQty);
      const local = final && !complete ? 'RECONCILING' : st.status;
      const resolved = final && complete;
      await c.query(
        `UPDATE live_orders SET status=$2, dispatch_pending=false, exchange_status=$7, exchange_order_id=$3, executed_qty=$4, cumm_quote_qty=$5, not_found_count=0, updated_at=now(),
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
  private async dailyLossBlock(lock: PoolClient, a: LiveAccountRow, lim: LiveLimits, holdings: Holding[], rules: Map<string, SymbolRules>, tickers: Map<string, Ticker>): Promise<string | null> {
    const dayStart = Math.floor(this.now() / DAY_MS) * DAY_MS;
    const ref = (await lock.query(`SELECT equity_usdt, net_contributions FROM live_equity WHERE account_id=$1 AND ts >= $2 ORDER BY ts LIMIT 1`, [a.id, new Date(dayStart)])).rows[0];
    if (!ref || ref.equity_usdt <= 0) return null;
    const contrib = (await lock.query(`SELECT COALESCE(sum(value_usdt),0) v FROM live_cash_flows WHERE account_id=$1`, [a.id])).rows[0].v;
    const eq = holdings.filter((h) => this.managed(a, h.asset)).reduce((s, h) => s + (h.free + h.locked) * (priceUsdt(h.asset, rules, tickers) ?? 0), 0);
    const loss = (ref.equity_usdt + (contrib - ref.net_contributions) - eq) / (ref.equity_usdt + (contrib - ref.net_contributions));
    return loss * 100 >= lim.dailyLossLimitPct ? `daily trading loss ${(loss * 100).toFixed(2)} % reached the ${lim.dailyLossLimitPct} % limit (buys blocked until 00:00 UTC)` : null;
  }

  private async recordEquity(lock: PoolClient, a: LiveAccountRow, plan: Plan) {
    const contrib = (await lock.query(`SELECT COALESCE(sum(value_usdt),0) v FROM live_cash_flows WHERE account_id=$1`, [a.id])).rows[0].v;
    const ts = new Date(Math.floor(this.now() / 60_000) * 60_000);
    await lock.query(
      `INSERT INTO live_equity (account_id, ts, equity_usdt, btc_share, net_contributions) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (account_id, ts) DO UPDATE SET equity_usdt=$3, btc_share=$4, net_contributions=$5`,
      [a.id, ts, plan.equityUsdt, plan.currentShare, contrib],
    );
  }

  private async event(lock: PoolClient, a: LiveAccountRow, level: 'info' | 'warn' | 'error', kind: string, message: string) {
    this.log(`[${a.name}] ${message}`);
    await lock.query(`INSERT INTO system_events (level, kind, message, data) VALUES ($1,$2,$3,$4)`, [level, kind, `[live ${a.name}] ${message}`, JSON.stringify({ accountId: a.id })]).catch(() => undefined);
  }
}

/**
 * Exchange evidence that an order Binance does not show was never accepted. Negative lookups alone never qualify:
 * an accepted order can be invisible for a while. Releasing needs a record from the worker that made the one
 * dispatch call: Binance rejected it, or the request never left the process (and exchange time has passed the
 * signed dispatch deadline, so even a misclassified delivery could no longer be accepted).
 */
export function nonAcceptance(
  o: { send_outcome: string | null; sign_timestamp: string | number | null; recv_window_ms: number | null; dispatch_pending: boolean; not_found_count: number; last_error: string | null },
  serverNow: number | undefined,
): { final: true; status: 'REJECTED' | 'NOT_SENT'; basis: string; watch: boolean } | { final: false; reason: string } {
  const out = o.send_outcome;
  const deadline = o.sign_timestamp != null ? Number(o.sign_timestamp) + Number(o.recv_window_ms ?? 5000) + DISPATCH_CLOCK_MARGIN_MS : null;
  const closed = deadline !== null && serverNow !== undefined && serverNow > deadline;
  if (out?.startsWith('rejected:')) {
    return { final: true, status: 'REJECTED', watch: false, basis: `proof: Binance answered the only dispatch of this order with a rejection (${out.slice(10)})` };
  }
  if (out?.startsWith('not_sent:') && closed) {
    return { final: true, status: 'NOT_SENT', watch: true, basis: `proof: ${out.slice(10)}; Binance shows no such order; exchange time ${iso(serverNow!)} is past the dispatch deadline ${iso(deadline!)}` };
  }
  const dispatch = out ? `dispatch result recorded by the sending worker: ${out}`
    : o.dispatch_pending ? 'the dispatching worker has not reported the result of its request (it may still send it)'
    : `dispatch result: ${o.last_error ?? 'not recorded'}`;
  const window = deadline === null ? 'no signed dispatch deadline is recorded (order predates migration 011)'
    : serverNow === undefined ? `exchange time unavailable; dispatch deadline ${iso(deadline)}`
    : closed ? `exchange time is past the dispatch deadline ${iso(deadline)}, so no further delivery can be accepted, but a delivery before it may still appear`
    : `Binance can still accept this request until ${iso(deadline)} (exchange time)`;
  const proven = out?.startsWith('not_sent:') ? 'the request is recorded as never sent; it is released once the dispatch deadline has passed'
    : 'acceptance cannot be excluded. Evidence that releases it: Binance shows the order (then it is booked automatically), or the sending worker\'s record that Binance rejected it or that it never left the process';
  return { final: false, reason: `outcome unknown after ${o.not_found_count} negative lookup(s); ${dispatch}; ${window}; ${proven}. No order is sent meanwhile` };
}
