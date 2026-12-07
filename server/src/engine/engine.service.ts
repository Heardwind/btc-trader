import { Injectable, Logger } from '@nestjs/common';
import { config } from '../config';
import { loadCandles, toMap } from '../db/candles';
import { PoolClient } from 'pg';
import { DbService } from '../db/db.service';
import { floorHour } from '../market/clients';
import { MarketDataService } from '../market/market-data.service';
import { LadderLot, LadderState } from '../strategy/ladder';
import { getLadder, getStrategy, getStrategyMeta, isLadder } from '../strategy/registry';
import { Bar, HOUR_MS, Position, StrategyResult } from '../strategy/types';
import { floorStep, isFlat, MIN_NOTIONAL, simulateBookBuy, simulateBookSell } from './fill-model';
import { Intended, planSpotOrder } from './planner';
import { DAY_MS, isDailyCloseBar } from '../strategy/daily';

export const FILL_MODEL_ID = 'binance-book-walk@1';
export const ENGINE_VERSION = 'engine@1';

export interface PortfolioRow {
  id: number;
  name: string;
  strategy_id: string;
  mode: string;
  status: string;
  role: string;
  starting_capital: number;
  started_at: Date;
  archived_at?: Date | null;
  archived_note?: string | null;
}

export interface BalanceRow {
  usdt: number;
  btc: number;
  entry_price: number | null;
  entry_time: Date | null;
  stop_price: number | null;
}

/** One order of a ladder decision: a new lot at `level`, or the full sale of lot `lotId`. */
type LadderLeg = ({ side: 'BUY'; budgetUsdt: number; stopPrice: null } | { side: 'SELL'; qty: number; lotId: string; targetPct: number }) & { level: number };

const fmt = (n: number, d = 0) => n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

/**
 * Deterministic execution path: data -> strategy -> hard risk gate -> simulated fill -> ledger.
 * No language model is involved anywhere in this path.
 */
@Injectable()
export class EngineService {
  private readonly log = new Logger(EngineService.name);
  private lastDecided = new Map<number, number>();
  private busy = false;
  private timers: NodeJS.Timeout[] = [];
  startedAt = Date.now();
  lastTickAt: number | null = null;
  /** Engine clock. Only the scripted verification replaces it (to replay a scenario hour by hour). */
  now: () => number = () => Date.now();

  constructor(private readonly db: DbService, private readonly market: MarketDataService) {}

  async start() {
    await this.reconcileOnBoot();
    await this.snapshotEquity();
    this.timers.push(setInterval(() => void this.tick().catch((e) => this.log.error(e)), 5_000));
    this.timers.push(setInterval(() => void this.snapshotEquity().catch((e) => this.log.error(e)), 60_000));
    void this.tick();
  }

  stop() {
    this.timers.forEach(clearInterval);
  }

  async portfolios(): Promise<PortfolioRow[]> {
    return (await this.db.pool.query(`SELECT * FROM portfolios ORDER BY id`)).rows;
  }

  async balance(portfolioId: number): Promise<BalanceRow> {
    return (await this.db.pool.query(`SELECT * FROM balances WHERE portfolio_id=$1`, [portfolioId])).rows[0];
  }

  positionOf(b: BalanceRow, price: number): Position | null {
    if (isFlat(b.btc, price)) return null;
    return {
      qty: b.btc,
      entryPrice: b.entry_price ?? price,
      entryTime: b.entry_time ? b.entry_time.getTime() : 0,
      stopPrice: b.stop_price,
    };
  }

  // ---------------------------------------------------------------- recovery

  private async reconcileOnBoot() {
    // 1. Decisions that wanted an order but have none: the process died between the two transactions.
    const orphans = await this.db.pool.query(
      `SELECT d.id, d.portfolio_id, d.action FROM decisions d LEFT JOIN orders o ON o.decision_id = d.id
       WHERE d.action IN ('BUY','SELL') AND o.id IS NULL`,
    );
    for (const d of orphans.rows) {
      await this.db.pool.query(
        `INSERT INTO orders (client_order_id, portfolio_id, decision_id, side, status, status_reason)
         VALUES ($1,$2,$3,$4,'CANCELLED',$5) ON CONFLICT DO NOTHING`,
        [`paper-${d.portfolio_id}-${d.id}`, d.portfolio_id, d.id, d.action, 'Engine stopped between decision and simulated fill; not retried because the decision-time price is no longer observable.'],
      );
      await this.db.event('warn', 'reconcile', `Decision ${d.id} had no order after restart; marked CANCELLED (no duplicate trade).`);
    }
    // 2. Ledger check: balances must equal starting capital + sum of fills.
    const r = await this.db.pool.query(`
      SELECT p.id, p.name, p.starting_capital, b.usdt, b.btc,
        p.starting_capital + COALESCE(SUM(CASE WHEN f.side='BUY' THEN -f.quote_qty ELSE f.quote_qty - f.fee END),0) AS usdt_calc,
        COALESCE(SUM(CASE WHEN f.side='BUY' THEN f.qty - f.fee ELSE -f.qty END),0) AS btc_calc
      FROM portfolios p JOIN balances b ON b.portfolio_id=p.id LEFT JOIN fills f ON f.portfolio_id=p.id
      GROUP BY p.id, b.usdt, b.btc`);
    for (const x of r.rows) {
      if (Math.abs(x.usdt - x.usdt_calc) > 1e-6 || Math.abs(x.btc - x.btc_calc) > 1e-10) {
        await this.db.event('error', 'reconcile', `Ledger mismatch for ${x.name}: balances ${x.usdt}/${x.btc} vs fills ${x.usdt_calc}/${x.btc_calc}`, x);
        this.log.error(`ledger mismatch for portfolio ${x.id}`);
      }
    }
    // 3. Resume after the last decided bar for each portfolio.
    const last = await this.db.pool.query(`SELECT portfolio_id, max(bar_open_time) t FROM decisions GROUP BY 1`);
    for (const x of last.rows) this.lastDecided.set(x.portfolio_id, new Date(x.t).getTime());
    // 4. Holes before the last decided bar (earlier outages) are recorded as MISSED too, so every bar since a
    //    portfolio started has exactly one decision row.
    for (const p of await this.portfolios()) {
      const lastT = this.lastDecided.get(p.id);
      if (lastT !== undefined) await this.insertMissed(p, floorHour(new Date(p.started_at).getTime()), lastT - HOUR_MS, 'Recorded at engine start: no decision exists for this bar');
    }
    await this.db.event('info', 'restart', `Engine started (${ENGINE_VERSION}, fill model ${FILL_MODEL_ID}); ${orphans.rowCount} orphan decision(s) reconciled.`);
  }

  // ---------------------------------------------------------------- decisions

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      this.lastTickAt = this.now();
      const barOpen = floorHour(this.now()) - HOUR_MS;
      if (this.now() < barOpen + HOUR_MS + config.decisionDelayMs) return;
      for (const p of await this.portfolios()) {
        if (p.status !== 'active' && p.status !== 'testing') continue;
        if ((this.lastDecided.get(p.id) ?? 0) >= barOpen) continue;
        if (barOpen + HOUR_MS <= new Date(p.started_at).getTime()) continue; // bar closed before this portfolio existed
        try {
          await this.recordMissedInterval(p, barOpen);
          await this.decide(p, barOpen);
        } catch (e) {
          this.log.error(`decision failed for ${p.name}: ${(e as Error).stack}`);
          await this.db.event('error', 'decision_error', `Decision for ${p.name} failed: ${(e as Error).message}`);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  async loadInputs(strategyId: string, barOpen: number) {
    const s = getStrategy(strategyId); // single-position strategies only; ladders use loadLadderBars
    const from = barOpen - (s.lookback - 1) * HOUR_MS;
    const [bars, cb, prem, usdt] = await Promise.all([
      loadCandles(this.db.pool, 'binance', 'BTCUSDT', from, barOpen + HOUR_MS),
      loadCandles(this.db.pool, 'coinbase', 'BTC-USD', barOpen - 30 * HOUR_MS, barOpen + HOUR_MS),
      loadCandles(this.db.pool, 'binance_um_premium', 'BTCUSDT', barOpen - 30 * 24 * HOUR_MS, barOpen + HOUR_MS),
      loadCandles(this.db.pool, 'coinbase', 'USDT-USD', barOpen, barOpen + HOUR_MS),
    ]);
    return { s, bars, coinbase: toMap(cb), premium: toMap(prem), usdtUsd: usdt[0] ?? null };
  }

  private async decide(p: PortfolioRow, barOpen: number) {
    const now = this.now();
    const lag = now - (barOpen + HOUR_MS);
    const bal = await this.balance(p.id);

    if (lag > config.maxDecisionLagMs) {
      await this.record(p, barOpen, 'MISSED', 'NONE', `Engine was not running when the ${new Date(barOpen + HOUR_MS).toISOString().slice(11, 16)} UTC bar closed; no trade is simulated after the fact.`, [], { lagMs: lag }, null);
      return;
    }
    if (isLadder(p.strategy_id)) return this.decideLadder(p, barOpen, lag, bal);

    const { s, bars, coinbase, premium, usdtUsd } = await this.loadInputs(p.strategy_id, barOpen);
    const sp = s.params as Record<string, unknown>;
    // The decision bar must exist and the most recent `contiguousBars` must be gap-free (default: the whole window).
    const need = s.contiguousBars ?? s.lookback;
    const recent = bars.slice(-need);
    const binanceOk = recent.length === need && bars[bars.length - 1].openTime === barOpen && recent[need - 1].openTime - recent[0].openTime === (need - 1) * HOUR_MS;
    const cbOk = !sp.useCoinbase || coinbase.has(barOpen);
    const premOk = !sp.usePremium || premium.has(barOpen);
    if ((!binanceOk || !cbOk || !premOk) && lag < config.decisionDeadlineMs) return; // keep waiting for data

    const bar = bars[bars.length - 1];
    const inputs: Record<string, unknown> = {
      bar: bar ?? null,
      takerBuyShare: bar?.volume ? (bar.takerBuyBase ?? 0) / bar.volume : null,
      coinbaseBar: coinbase.get(barOpen) ?? null,
      usdtUsd: usdtUsd?.close ?? null,
      binanceUsd: bar && usdtUsd ? bar.close * usdtUsd.close : null,
      crossVenueBps: bar && usdtUsd && coinbase.get(barOpen) ? ((bar.close * usdtUsd.close) / coinbase.get(barOpen)!.close - 1) * 1e4 : null,
      premiumBps: premium.get(barOpen) ? premium.get(barOpen)!.close * 1e4 : null,
      book: this.market.book ? { bid: this.market.book.bids[0]?.[0], ask: this.market.book.asks[0]?.[0], ageMs: this.market.bookAgeMs(), spreadBps: this.market.spreadBps() } : null,
      balance: { usdt: bal.usdt, btc: bal.btc },
      decisionLagMs: lag,
      missing: [!binanceOk && 'binance', !cbOk && 'coinbase', !premOk && 'premium'].filter(Boolean),
    };

    if (!binanceOk) {
      await this.record(p, barOpen, 'BLOCKED', 'NONE', `Blocked: Binance 1h candles incomplete ${Math.round(lag / 1000)}s after the close (stale data); no action taken.`, [], inputs, null);
      return;
    }

    const position = this.positionOf(bal, bar.close);
    const barEquity = bal.usdt + bal.btc * bar.close;
    const exposure = barEquity > 0 ? (bal.btc * bar.close) / barEquity : 0;
    // Daily strategies whose latest daily close was never acted on (engine offline, or data blocked) evaluate THAT
    // close once now: the signal comes from the daily close, the account and the price are today's. No stale trade
    // is replayed at an old price, and the catch-up is recorded so it happens only once.
    const catchUp = await this.pendingDailyClose(p, s.cadence, barOpen);
    const evalBars = catchUp === null ? bars : (await this.loadInputs(p.strategy_id, catchUp)).bars;
    const r: StrategyResult = s.evaluate({ bars: evalBars, coinbase, premium, position, exposure });
    let action: string = r.action;
    let reason = catchUp === null ? r.reason : `Catch-up for the missed ${new Date(catchUp + HOUR_MS).toISOString().slice(0, 10)} 00:00 UTC daily close: ${r.reason} Sized and filled at the current price.`;
    if (catchUp !== null) inputs.catchUpFor = new Date(catchUp).toISOString();
    const equity = bal.usdt + bal.btc * (this.market.mid() ?? bar.close);
    // Same sizing rule as the backtest (planSpotOrder): valued at the decision bar's close, capped by the risk limit.
    const intended: Intended | null = planSpotOrder(r, bal, bar.close, config.risk.maxExposure);

    if (intended) {
      const blocks = await this.riskBlocks(p, intended, equity);
      if (blocks.length) {
        action = 'BLOCKED';
        reason = `Blocked ${intended.side === 'BUY' ? 'entry' : 'exit'}: ${blocks.join('; ')}. Strategy: ${r.reason}`;
      }
    }

    const decision = await this.record(p, barOpen, action, r.signal, reason, r.conditions, inputs, intended);
    if (decision && (action === 'BUY' || action === 'SELL') && intended) {
      await this.execute(p, decision.id, decision.decidedAt, intended);
    }
  }

  /** Latest daily-close bar (open time) that a daily strategy has not acted on yet, or null. */
  private async pendingDailyClose(p: PortfolioRow, cadence: string | undefined, barOpen: number): Promise<number | null> {
    if (cadence !== 'daily' || isDailyCloseBar(barOpen)) return null;
    const dc = Math.floor((barOpen + HOUR_MS) / DAY_MS) * DAY_MS - HOUR_MS;
    if (dc + HOUR_MS <= new Date(p.started_at).getTime()) return null; // that close was before the portfolio existed
    const r = await this.db.pool.query(
      `SELECT 1 FROM decisions WHERE portfolio_id=$1 AND ((bar_open_time=$2 AND action NOT IN ('MISSED','BLOCKED')) OR (bar_open_time>$2 AND inputs->>'catchUpFor'=$3)) LIMIT 1`,
      [p.id, new Date(dc), new Date(dc).toISOString()],
    );
    return r.rowCount ? null : dc;
  }

  /** Bars after the last decided one and before `barOpen` that were never decided are recorded as MISSED. */
  private async recordMissedInterval(p: PortfolioRow, barOpen: number) {
    const last = this.lastDecided.get(p.id);
    const from = last !== undefined ? last + HOUR_MS : floorHour(new Date(p.started_at).getTime());
    await this.insertMissed(p, from, barOpen - HOUR_MS, 'Not decided: the engine was not running or not deciding');
  }

  async insertMissed(p: PortfolioRow, from: number, to: number, why: string) {
    if (from > to) return 0;
    const n = (to - from) / HOUR_MS + 1;
    let closes = 0;
    for (let t = from; t <= to; t += HOUR_MS) if (isDailyCloseBar(t)) closes++;
    const reason = `${why} (${new Date(from).toISOString().slice(0, 16)} → ${new Date(to + HOUR_MS).toISOString().slice(0, 16)} UTC, ${n} bar(s), ${closes} daily close(s)). No trade is simulated at those bars' prices; a daily strategy evaluates its latest missed daily close once, at the next on-time bar.`;
    const r = await this.db.pool.query(
      `INSERT INTO decisions (portfolio_id, strategy_id, bar_open_time, action, signal, reason, conditions, inputs, intended_order, decided_at)
       SELECT $1, $2, t, 'MISSED', 'NONE', $3, '[]', $4, NULL, $5 FROM generate_series($6::timestamptz, $7::timestamptz, interval '1 hour') t
       ON CONFLICT (portfolio_id, bar_open_time) DO NOTHING`,
      [p.id, p.strategy_id, reason, JSON.stringify({ missedInterval: { from: new Date(from), to: new Date(to + HOUR_MS), bars: n, dailyCloses: closes } }), new Date(this.now()), new Date(from), new Date(to)],
    );
    if (r.rowCount) {
      await this.db.event('warn', 'missed_interval', `${p.name}: ${r.rowCount} undecided bar(s) recorded as MISSED (${new Date(from).toISOString().slice(0, 16)} → ${new Date(to + HOUR_MS).toISOString().slice(0, 16)} UTC, ${closes} daily close(s)).`, { portfolioId: p.id, from: new Date(from), to: new Date(to + HOUR_MS), bars: r.rowCount });
      this.lastDecided.set(p.id, Math.max(this.lastDecided.get(p.id) ?? 0, to));
    }
    return r.rowCount ?? 0;
  }

  /** Hard limits. These live outside strategies (and outside any model) and cannot be overridden by them. */
  private async riskBlocks(p: PortfolioRow, o: Intended, equity: number): Promise<string[]> {
    const blocks: string[] = [];
    if (config.risk.emergencyStop) blocks.push('emergency stop is ON');
    if (this.market.isBookStale()) {
      const age = this.market.bookAgeMs();
      blocks.push(`order book stale (${age === null ? 'never received' : `${Math.round(age / 1000)}s old`}, limit ${config.risk.maxBookAgeMs / 1000}s)`);
    }
    if (o.side === 'BUY') {
      const spread = this.market.spreadBps();
      if (spread !== null && spread > config.risk.maxSpreadBps) blocks.push(`spread ${spread.toFixed(2)} bps exceeds the ${config.risk.maxSpreadBps} bps limit`);
      const dayStart = await this.db.pool.query(
        `SELECT equity FROM equity_snapshots WHERE portfolio_id=$1 AND ts >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' ORDER BY ts LIMIT 1`,
        [p.id],
      );
      const ref = dayStart.rows[0]?.equity;
      if (ref && (1 - equity / ref) * 100 >= config.risk.dailyLossLimitPct) {
        blocks.push(`daily loss ${((1 - equity / ref) * 100).toFixed(2)}% reached the ${config.risk.dailyLossLimitPct}% limit`);
      }
      if (o.budgetUsdt < MIN_NOTIONAL) blocks.push('no USDT available within the exposure limit');
    }
    return blocks;
  }

  private async record(p: PortfolioRow, barOpen: number, action: string, signal: string, reason: string, conditions: unknown[], inputs: unknown, intended: Intended | { legs: LadderLeg[] } | null) {
    const r = await this.db.pool.query(
      `INSERT INTO decisions (portfolio_id, strategy_id, bar_open_time, action, signal, reason, conditions, inputs, intended_order, decided_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (portfolio_id, bar_open_time) DO NOTHING RETURNING id, decided_at`,
      [p.id, p.strategy_id, new Date(barOpen), action, signal, reason, JSON.stringify(conditions), JSON.stringify(inputs), intended ? JSON.stringify(intended) : null, new Date(this.now())],
    );
    this.lastDecided.set(p.id, barOpen);
    if (!r.rowCount) return null; // already decided (e.g. a second engine instance): never act twice
    this.log.log(`[${p.name}] ${action}: ${reason}`);
    return { id: r.rows[0].id as string, decidedAt: new Date(r.rows[0].decided_at).getTime() };
  }

  private async execute(p: PortfolioRow, decisionId: string, decidedAt: number, o: Intended) {
    const clientOrderId = `paper-${p.id}-${decisionId}`;
    let book;
    try {
      book = await this.market.freshBook(); // observed strictly after the decision
    } catch (e) {
      await this.db.pool.query(
        `INSERT INTO orders (client_order_id, portfolio_id, decision_id, side, status, status_reason) VALUES ($1,$2,$3,$4,'REJECTED',$5) ON CONFLICT DO NOTHING`,
        [clientOrderId, p.id, decisionId, o.side, `Could not fetch order book to price the fill: ${(e as Error).message}`],
      );
      return;
    }
    const sim = o.side === 'BUY'
      ? simulateBookBuy(book, o.budgetUsdt, config.feeBps, config.extraSlippageBps)
      : simulateBookSell(book, o.qty, config.feeBps, config.extraSlippageBps);

    await this.db.tx(async (c) => {
      const bal: BalanceRow = (await c.query(`SELECT * FROM balances WHERE portfolio_id=$1 FOR UPDATE`, [p.id])).rows[0];
      const ins = await c.query(
        `INSERT INTO orders (client_order_id, portfolio_id, decision_id, side, status, status_reason)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id`,
        [clientOrderId, p.id, decisionId, o.side, 'error' in sim ? 'REJECTED' : 'FILLED', 'error' in sim ? sim.error : null],
      );
      if (!ins.rowCount || 'error' in sim) return; // duplicate (idempotent) or rejected
      if (o.side === 'BUY' && sim.quoteQty > bal.usdt + 1e-9) throw new Error('insufficient USDT at fill time');
      if (o.side === 'SELL' && sim.qty > bal.btc + 1e-12) throw new Error('insufficient BTC at fill time');
      const bid = book.bids[0][0];
      const ask = book.asks[0][0];
      const mid = (bid + ask) / 2;
      const slip = ((o.side === 'BUY' ? sim.price / mid - 1 : 1 - sim.price / mid) * 1e4);
      await c.query(
        `INSERT INTO fills (order_id, portfolio_id, side, qty, price, quote_qty, fee, fee_asset, fee_usdt, ref_bid, ref_ask, book_ts, latency_ms, slippage_bps, model)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [ins.rows[0].id, p.id, sim.side, sim.qty, sim.price, sim.quoteQty, sim.fee, sim.feeAsset, sim.feeUsdt, bid, ask, new Date(book.ts), Math.max(0, book.ts - decidedAt), slip, FILL_MODEL_ID],
      );
      const usdt = bal.usdt + sim.usdtDelta;
      const btc = bal.btc + sim.btcDelta;
      const wasFlat = isFlat(bal.btc, sim.price);
      if (o.side === 'BUY' && wasFlat) {
        await c.query(`UPDATE balances SET usdt=$2, btc=$3, entry_price=$4, entry_time=now(), stop_price=$5, updated_at=now() WHERE portfolio_id=$1`, [p.id, usdt, btc, sim.price, o.stopPrice]);
      } else if (o.side === 'BUY') {
        // Adding to a position (rebalance): quantity-weighted average entry; entry time and stop unchanged.
        const avg = ((bal.entry_price ?? sim.price) * bal.btc + sim.price * (btc - bal.btc)) / btc;
        await c.query(`UPDATE balances SET usdt=$2, btc=$3, entry_price=$4, updated_at=now() WHERE portfolio_id=$1`, [p.id, usdt, btc, avg]);
      } else if (isFlat(btc, sim.price)) {
        await c.query(`UPDATE balances SET usdt=$2, btc=$3, entry_price=NULL, entry_time=NULL, stop_price=NULL, updated_at=now() WHERE portfolio_id=$1`, [p.id, usdt, btc]);
      } else {
        await c.query(`UPDATE balances SET usdt=$2, btc=$3, updated_at=now() WHERE portfolio_id=$1`, [p.id, usdt, btc]); // partial reduction
      }
      await c.query(
        `INSERT INTO equity_snapshots (portfolio_id, ts, equity, usdt, btc, mark_price) VALUES ($1, now(), $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [p.id, usdt + btc * mid, usdt, btc, mid],
      );
      this.log.log(`[${p.name}] simulated ${sim.side} ${sim.qty} BTC @ ${fmt(sim.price, 2)} fee ${sim.fee.toFixed(8)} ${sim.feeAsset}`);
    });
  }

  // ---------------------------------------------------------------- equity

  async snapshotEquity() {
    const mid = this.market.mid();
    if (mid === null || this.market.isBookStale()) return; // never mark to a stale price
    const ts = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    await this.db.pool.query(
      `INSERT INTO equity_snapshots (portfolio_id, ts, equity, usdt, btc, mark_price)
       SELECT b.portfolio_id, $1, b.usdt + b.btc * $2, b.usdt, b.btc, $2 FROM balances b
       ON CONFLICT DO NOTHING`,
      [ts, mid],
    );
  }

  // ---------------------------------------------------------------- H4 lot ladders

  async loadLadderBars(lookback: number, barOpen: number): Promise<Bar[]> {
    return loadCandles(this.db.pool, 'binance', 'BTCUSDT', barOpen - (lookback - 1) * HOUR_MS, barOpen + HOUR_MS);
  }

  async openLots(portfolioId: number, c?: PoolClient): Promise<LadderLot[]> {
    const r = await (c ?? this.db.pool).query(`SELECT * FROM lots WHERE portfolio_id=$1 AND status='OPEN' ORDER BY level`, [portfolioId]);
    return r.rows.map((x) => ({ id: String(x.id), level: x.level, qtyNet: x.qty_net, cost: x.cost_usdt, entryTime: new Date(x.entry_time).getTime(), entryPrice: x.entry_price }));
  }

  async ladderState(portfolioId: number): Promise<LadderState | null> {
    const r = (await this.db.pool.query(`SELECT * FROM ladder_state WHERE portfolio_id=$1`, [portfolioId])).rows[0];
    return r ? { reference: r.reference, referenceAt: r.reference_at ? new Date(r.reference_at).getTime() : null, armed: r.armed } : null;
  }

  private async saveLadderState(c: PoolClient | DbService['pool'], portfolioId: number, st: LadderState, barOpen: number) {
    await c.query(
      `INSERT INTO ladder_state (portfolio_id, reference, reference_at, armed, bar_open_time, updated_at) VALUES ($1,$2,$3,$4,$5,now())
       ON CONFLICT (portfolio_id) DO UPDATE SET reference=$2, reference_at=$3, armed=$4, bar_open_time=$5, updated_at=now()`,
      [portfolioId, st.reference, st.referenceAt === null ? null : new Date(st.referenceAt), JSON.stringify(st.armed), new Date(barOpen)],
    );
  }

  /** Expected exit cost used for target checks: both taker fees and half the live spread + the modeled extra slippage. */
  ladderCosts() {
    return { feeBps: config.feeBps, slipBps: (this.market.spreadBps() ?? 0) / 2 + config.extraSlippageBps };
  }

  private async decideLadder(p: PortfolioRow, barOpen: number, lag: number, bal: BalanceRow) {
    const s = getLadder(p.strategy_id);
    const bars = await this.loadLadderBars(s.lookback, barOpen);
    const recent = bars.slice(-s.contiguousBars);
    const binanceOk = recent.length === s.contiguousBars && bars[bars.length - 1].openTime === barOpen && recent[recent.length - 1].openTime - recent[0].openTime === (s.contiguousBars - 1) * HOUR_MS;
    if (!binanceOk && lag < config.decisionDeadlineMs) return; // keep waiting for data
    const bar = bars[bars.length - 1];
    const inputs: Record<string, unknown> = {
      bar: bar ?? null,
      book: this.market.book ? { bid: this.market.book.bids[0]?.[0], ask: this.market.book.asks[0]?.[0], ageMs: this.market.bookAgeMs(), spreadBps: this.market.spreadBps() } : null,
      balance: { usdt: bal.usdt, btc: bal.btc },
      decisionLagMs: lag,
      missing: binanceOk ? [] : ['binance'],
    };
    if (!binanceOk) {
      await this.record(p, barOpen, 'BLOCKED', 'NONE', `Blocked: Binance 1h candles incomplete ${Math.round(lag / 1000)}s after the close (stale data); no action taken.`, [], inputs, null);
      return;
    }
    const lots = await this.openLots(p.id);
    const state = await this.ladderState(p.id);
    const costs = this.ladderCosts();
    const r = s.evaluate({ bars, lots, state, usdt: bal.usdt, btc: bal.btc, maxExposure: config.risk.maxExposure, costs });
    const equity = bal.usdt + bal.btc * (this.market.mid() ?? bar.close);
    const legs: LadderLeg[] = [
      ...r.exits.map((e): LadderLeg => ({ side: 'SELL', qty: floorStep(lots.find((l) => l.id === e.lotId)!.qtyNet), lotId: e.lotId, targetPct: e.targetPct, level: e.level })),
      ...r.entries.map((e): LadderLeg => ({ side: 'BUY', budgetUsdt: e.budgetUsdt, stopPrice: null, level: e.level })),
    ];
    const ok: LadderLeg[] = [];
    const blockedText: string[] = [];
    for (const leg of legs) {
      const blocks = await this.riskBlocks(p, leg, equity);
      if (blocks.length) blockedText.push(`${leg.side === 'BUY' ? 'buy' : 'sell'} L${leg.level}: ${blocks.join('; ')}`);
      else ok.push(leg);
    }
    let action: string = r.action;
    let reason = r.reason;
    if (legs.length && !ok.length) {
      action = 'BLOCKED';
      reason = `Blocked ${blockedText.join(' | ')}. Strategy: ${r.reason}`;
    } else if (blockedText.length) {
      action = ok.some((l) => l.side === 'BUY') ? 'BUY' : 'SELL';
      reason = `${r.reason} Blocked: ${blockedText.join(' | ')}.`;
    }
    inputs.ladder = { costs, state: r.state, levels: r.levels, nextBuy: r.nextBuy, openLots: lots.map((l) => ({ id: l.id, level: l.level, entryPrice: l.entryPrice, cost: l.cost })) };
    const signal = ok.some((l) => l.side === 'BUY') ? 'ENTER' : ok.length ? 'EXIT' : 'NONE';
    const decision = await this.record(p, barOpen, action, signal, reason, r.conditions, inputs, ok.length ? { legs: ok } : null);
    if (!decision) return;
    if (ok.length) await this.executeLadder(p, decision.id, decision.decidedAt, ok, r.state, bars, barOpen);
    else await this.saveLadderState(this.db.pool, p.id, s.settle(r.state, bars, lots), barOpen);
  }

  /** All legs of one decision against one fresh book, in one transaction with lots, balances and ladder state. */
  private async executeLadder(p: PortfolioRow, decisionId: string, decidedAt: number, legs: LadderLeg[], decisionState: LadderState, bars: Bar[], barOpen: number) {
    const s = getLadder(p.strategy_id);
    const cid = (i: number) => `paper-${p.id}-${decisionId}-${i}`;
    let book;
    try {
      book = await this.market.freshBook(); // observed strictly after the decision
    } catch (e) {
      for (const [i, leg] of legs.entries()) {
        await this.db.pool.query(
          `INSERT INTO orders (client_order_id, portfolio_id, decision_id, leg, side, status, status_reason) VALUES ($1,$2,$3,$4,$5,'REJECTED',$6) ON CONFLICT DO NOTHING`,
          [cid(i), p.id, decisionId, i, leg.side, `Could not fetch order book to price the fill: ${(e as Error).message}`],
        );
      }
      await this.saveLadderState(this.db.pool, p.id, s.settle(decisionState, bars, await this.openLots(p.id)), barOpen);
      return;
    }
    const bid = book.bids[0][0];
    const ask = book.asks[0][0];
    const mid = (bid + ask) / 2;
    await this.db.tx(async (c) => {
      const bal: BalanceRow = (await c.query(`SELECT * FROM balances WHERE portfolio_id=$1 FOR UPDATE`, [p.id])).rows[0];
      let usdt = bal.usdt;
      let btc = bal.btc;
      for (const [i, leg] of legs.entries()) {
        const sim = leg.side === 'BUY' ? simulateBookBuy(book, Math.min(leg.budgetUsdt, usdt), config.feeBps, config.extraSlippageBps) : simulateBookSell(book, leg.qty, config.feeBps, config.extraSlippageBps);
        const ins = await c.query(
          `INSERT INTO orders (client_order_id, portfolio_id, decision_id, leg, side, status, status_reason) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id`,
          [cid(i), p.id, decisionId, i, leg.side, 'error' in sim ? 'REJECTED' : 'FILLED', 'error' in sim ? sim.error : null],
        );
        if (!ins.rowCount || 'error' in sim) continue; // duplicate (idempotent) or rejected
        if (leg.side === 'BUY' && sim.quoteQty > usdt + 1e-9) throw new Error('insufficient USDT at fill time');
        if (leg.side === 'SELL' && sim.qty > btc + 1e-12) throw new Error('insufficient BTC at fill time');
        const slip = (leg.side === 'BUY' ? sim.price / mid - 1 : 1 - sim.price / mid) * 1e4;
        const f = await c.query(
          `INSERT INTO fills (order_id, portfolio_id, side, qty, price, quote_qty, fee, fee_asset, fee_usdt, ref_bid, ref_ask, book_ts, latency_ms, slippage_bps, model, filled_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$12) RETURNING id`,
          [ins.rows[0].id, p.id, sim.side, sim.qty, sim.price, sim.quoteQty, sim.fee, sim.feeAsset, sim.feeUsdt, bid, ask, new Date(book.ts), Math.max(0, book.ts - decidedAt), slip, FILL_MODEL_ID],
        );
        usdt += sim.usdtDelta;
        btc += sim.btcDelta;
        if (leg.side === 'BUY') {
          await c.query(
            `INSERT INTO lots (portfolio_id, level, status, entry_fill_id, entry_time, entry_price, qty_gross, qty_net, cost_usdt, entry_fee_usdt)
             VALUES ($1,$2,'OPEN',$3,$4,$5,$6,$7,$8,$9)`,
            [p.id, leg.level, f.rows[0].id, new Date(book.ts), sim.price, sim.qty, sim.btcDelta, sim.quoteQty, sim.feeUsdt],
          );
        } else {
          const u = await c.query(
            `UPDATE lots SET status='CLOSED', exit_fill_id=$3, exit_time=$4, exit_price=$5, exit_qty=$6, proceeds_usdt=$7, exit_fee_usdt=$8,
               realized_pnl=$7 - cost_usdt, exit_target_pct=$9 WHERE id=$1 AND portfolio_id=$2 AND status='OPEN'`,
            [leg.lotId, p.id, f.rows[0].id, new Date(book.ts), sim.price, sim.qty, sim.usdtDelta, sim.feeUsdt, leg.targetPct],
          );
          if (u.rowCount !== 1) throw new Error(`lot ${leg.lotId} is not open`);
        }
        this.log.log(`[${p.name}] simulated ${sim.side} L${leg.level} ${sim.qty} BTC @ ${fmt(sim.price, 2)}`);
      }
      await c.query(`UPDATE balances SET usdt=$2, btc=$3, updated_at=now() WHERE portfolio_id=$1`, [p.id, usdt, btc]);
      await c.query(`INSERT INTO equity_snapshots (portfolio_id, ts, equity, usdt, btc, mark_price) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [p.id, new Date(book.ts), usdt + btc * mid, usdt, btc, mid]);
      await this.saveLadderState(c, p.id, s.settle(decisionState, bars, await this.openLots(p.id, c)), barOpen);
    });
  }

  // ---------------------------------------------------------------- dashboard helpers

  /** What the strategy would conclude if the current (forming) hour closed at the live price. */
  async provisional(p: PortfolioRow) {
    const f = this.market.forming;
    if (!f.binance) return null;
    const barOpen = f.binance.openTime;
    if (isLadder(p.strategy_id)) {
      const s = getLadder(p.strategy_id);
      const bars = await this.loadLadderBars(s.lookback, barOpen - HOUR_MS);
      const live: Bar = { ...f.binance, close: this.market.mid() ?? f.binance.close };
      const window = [...bars.slice(-(s.lookback - 1)), live];
      const bal = await this.balance(p.id);
      const r = s.evaluate({ bars: window, lots: await this.openLots(p.id), state: await this.ladderState(p.id), usdt: bal.usdt, btc: bal.btc, maxExposure: config.risk.maxExposure, costs: this.ladderCosts() });
      return { barOpen, asOf: this.market.formingAt, signal: r.exits.length || r.entries.length ? 'LADDER' : 'NONE', action: r.action, reason: r.reason, conditions: r.conditions, ladder: { levels: r.levels, nextBuy: r.nextBuy, reference: r.state.reference } };
    }
    const { s, bars, coinbase, premium } = await this.loadInputs(p.strategy_id, barOpen - HOUR_MS);
    const live: Bar = { ...f.binance, close: this.market.mid() ?? f.binance.close };
    const window = [...bars.slice(-(s.lookback - 1)), live];
    if (window.length < s.lookback) return null;
    if (f.coinbase) coinbase.set(barOpen, f.coinbase);
    if (f.premium) premium.set(barOpen, f.premium);
    const bal = await this.balance(p.id);
    const eq = bal.usdt + bal.btc * live.close;
    const r = s.evaluate({ bars: window, coinbase, premium, position: this.positionOf(bal, live.close), exposure: eq > 0 ? (bal.btc * live.close) / eq : 0 });
    return { barOpen, asOf: this.market.formingAt, ...r };
  }
}
