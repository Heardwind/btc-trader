import { Injectable, Logger } from '@nestjs/common';
import { config } from '../config';
import { loadCandles, toMap } from '../db/candles';
import { DbService } from '../db/db.service';
import { floorHour } from '../market/clients';
import { MarketDataService } from '../market/market-data.service';
import { getStrategy } from '../strategy/registry';
import { Bar, HOUR_MS, Position, StrategyResult } from '../strategy/types';
import { floorStep, isFlat, simulateBookBuy, simulateBookSell } from './fill-model';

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
}

export interface BalanceRow {
  usdt: number;
  btc: number;
  entry_price: number | null;
  entry_time: Date | null;
  stop_price: number | null;
}

type Intended = { side: 'BUY'; budgetUsdt: number; stopPrice: number | null } | { side: 'SELL'; qty: number };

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
    await this.db.event('info', 'restart', `Engine started (${ENGINE_VERSION}, fill model ${FILL_MODEL_ID}); ${orphans.rowCount} orphan decision(s) reconciled.`);
  }

  // ---------------------------------------------------------------- decisions

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      this.lastTickAt = Date.now();
      const barOpen = floorHour(Date.now()) - HOUR_MS;
      if (Date.now() < barOpen + HOUR_MS + config.decisionDelayMs) return;
      for (const p of await this.portfolios()) {
        if (p.status !== 'active' && p.status !== 'testing') continue;
        if ((this.lastDecided.get(p.id) ?? 0) >= barOpen) continue;
        if (barOpen + HOUR_MS <= new Date(p.started_at).getTime()) continue; // bar closed before this portfolio existed
        try {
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
    const s = getStrategy(strategyId);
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
    const now = Date.now();
    const lag = now - (barOpen + HOUR_MS);
    const bal = await this.balance(p.id);

    if (lag > config.maxDecisionLagMs) {
      await this.record(p, barOpen, 'MISSED', 'NONE', `Engine was not running when the ${new Date(barOpen + HOUR_MS).toISOString().slice(11, 16)} UTC bar closed; no trade is simulated after the fact.`, [], { lagMs: lag }, null);
      return;
    }

    const { s, bars, coinbase, premium, usdtUsd } = await this.loadInputs(p.strategy_id, barOpen);
    const sp = s.params as Record<string, unknown>;
    const binanceOk = bars.length === s.lookback && bars[bars.length - 1].openTime === barOpen && bars[bars.length - 1].openTime - bars[0].openTime === (s.lookback - 1) * HOUR_MS;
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
    const r: StrategyResult = s.evaluate({ bars, coinbase, premium, position });
    let action: string = r.action;
    let reason = r.reason;
    let intended: Intended | null = null;
    const equity = bal.usdt + bal.btc * (this.market.mid() ?? bar.close);

    if (r.signal === 'ENTER') {
      const maxBtcValue = equity * config.risk.maxExposure - bal.btc * bar.close;
      intended = { side: 'BUY', budgetUsdt: Math.max(0, Math.min(bal.usdt, maxBtcValue)), stopPrice: r.stopPrice ?? null };
    } else if (r.signal === 'EXIT') {
      intended = { side: 'SELL', qty: floorStep(bal.btc) };
    }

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
      if (o.budgetUsdt < 5) blocks.push('no USDT available within the exposure limit');
    }
    return blocks;
  }

  private async record(p: PortfolioRow, barOpen: number, action: string, signal: string, reason: string, conditions: unknown[], inputs: unknown, intended: Intended | null) {
    const r = await this.db.pool.query(
      `INSERT INTO decisions (portfolio_id, strategy_id, bar_open_time, action, signal, reason, conditions, inputs, intended_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (portfolio_id, bar_open_time) DO NOTHING RETURNING id, decided_at`,
      [p.id, p.strategy_id, new Date(barOpen), action, signal, reason, JSON.stringify(conditions), JSON.stringify(inputs), intended ? JSON.stringify(intended) : null],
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
      if (o.side === 'BUY') {
        await c.query(`UPDATE balances SET usdt=$2, btc=$3, entry_price=$4, entry_time=now(), stop_price=$5, updated_at=now() WHERE portfolio_id=$1`, [p.id, usdt, btc, sim.price, o.stopPrice]);
      } else {
        await c.query(`UPDATE balances SET usdt=$2, btc=$3, entry_price=NULL, entry_time=NULL, stop_price=NULL, updated_at=now() WHERE portfolio_id=$1`, [p.id, usdt, btc]);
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

  // ---------------------------------------------------------------- dashboard helpers

  /** What the strategy would conclude if the current (forming) hour closed at the live price. */
  async provisional(p: PortfolioRow) {
    const f = this.market.forming;
    if (!f.binance) return null;
    const barOpen = f.binance.openTime;
    const { s, bars, coinbase, premium } = await this.loadInputs(p.strategy_id, barOpen - HOUR_MS);
    const live: Bar = { ...f.binance, close: this.market.mid() ?? f.binance.close };
    const window = [...bars.slice(-(s.lookback - 1)), live];
    if (window.length < s.lookback) return null;
    if (f.coinbase) coinbase.set(barOpen, f.coinbase);
    if (f.premium) premium.set(barOpen, f.premium);
    const bal = await this.balance(p.id);
    const r = s.evaluate({ bars: window, coinbase, premium, position: this.positionOf(bal, live.close) });
    return { barOpen, asOf: this.market.formingAt, ...r };
  }
}
