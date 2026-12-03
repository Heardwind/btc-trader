import { Injectable } from '@nestjs/common';
import { config } from '../config';
import { DbService } from '../db/db.service';
import { EngineService, ENGINE_VERSION, FILL_MODEL_ID, PortfolioRow } from '../engine/engine.service';
import { ClosedTrade, computeMetrics, drawdowns, EquityPoint } from '../engine/metrics';
import { MarketDataService } from '../market/market-data.service';
import { getStrategy } from '../strategy/registry';
import { HOUR_MS } from '../strategy/types';

interface FillRow {
  id: string;
  side: 'BUY' | 'SELL';
  qty: number;
  price: number;
  quote_qty: number;
  fee: number;
  fee_usdt: number;
  filled_at: Date;
}

/** Read-only views. Everything is derived from the persisted ledger, so a restart reproduces it exactly. */
@Injectable()
export class ReportingService {
  constructor(private readonly db: DbService, private readonly engine: EngineService, private readonly market: MarketDataService) {}

  private async portfolio(id: number): Promise<PortfolioRow> {
    const r = await this.db.pool.query(`SELECT * FROM portfolios WHERE id=$1`, [id]);
    if (!r.rowCount) throw new Error('portfolio not found');
    return r.rows[0];
  }

  private async fills(portfolioId: number): Promise<FillRow[]> {
    return (await this.db.pool.query(`SELECT * FROM fills WHERE portfolio_id=$1 ORDER BY filled_at, id`, [portfolioId])).rows;
  }

  private closedTrades(fills: FillRow[]): ClosedTrade[] {
    const out: ClosedTrade[] = [];
    let open: FillRow | null = null;
    for (const f of fills) {
      if (f.side === 'BUY') open = f;
      else if (open) {
        const received = f.quote_qty - f.fee;
        const net = received - open.quote_qty;
        out.push({ entryTime: open.filled_at.getTime(), exitTime: f.filled_at.getTime(), entryPrice: open.price, exitPrice: f.price, qty: f.qty, netPnl: net, fees: open.fee_usdt + f.fee_usdt, returnPct: net / open.quote_qty });
        open = null;
      }
    }
    return out;
  }

  private async snapshots(portfolioId: number, sinceMs?: number, bucket?: 'hour'): Promise<{ ts: number; equity: number; usdt: number; btc: number; mark: number }[]> {
    const since = new Date(sinceMs ?? 0);
    const sql = bucket
      ? `SELECT DISTINCT ON (date_trunc('hour', ts)) ts, equity, usdt, btc, mark_price FROM equity_snapshots
         WHERE portfolio_id=$1 AND ts >= $2 ORDER BY date_trunc('hour', ts), ts DESC`
      : `SELECT ts, equity, usdt, btc, mark_price FROM equity_snapshots WHERE portfolio_id=$1 AND ts >= $2 ORDER BY ts`;
    const r = await this.db.pool.query(sql, [portfolioId, since]);
    return r.rows.map((x) => ({ ts: new Date(x.ts).getTime(), equity: x.equity, usdt: x.usdt, btc: x.btc, mark: x.mark_price }));
  }

  async summary(p: PortfolioRow) {
    const bal = await this.engine.balance(p.id);
    const mid = this.market.mid();
    const stale = this.market.isBookStale();
    const snaps = await this.snapshots(p.id);
    const fills = await this.fills(p.id);
    const trades = this.closedTrades(fills);
    const markPrice = mid ?? snaps[snaps.length - 1]?.mark ?? null;
    const btcValue = markPrice === null ? null : bal.btc * markPrice;
    const equity = btcValue === null ? null : bal.usdt + btcValue;
    const series = snaps.map((s) => s.equity);
    if (equity !== null) series.push(equity);
    const dd = drawdowns([p.starting_capital, ...series]);
    const points: EquityPoint[] = snaps.map((s) => ({ ts: s.ts, equity: s.equity, exposure: (s.btc * s.mark) / s.equity }));
    const m = computeMetrics(points, trades, fills.reduce((a, f) => a + f.fee_usdt, 0), fills.reduce((a, f) => a + f.quote_qty, 0));
    const last = (await this.db.pool.query(`SELECT action, reason, decided_at, bar_open_time FROM decisions WHERE portfolio_id=$1 ORDER BY bar_open_time DESC LIMIT 1`, [p.id])).rows[0] ?? null;
    const s = getStrategy(p.strategy_id);
    return {
      id: p.id,
      name: p.name,
      strategyId: p.strategy_id,
      strategyName: s.name,
      strategyDescription: s.description,
      version: s.version,
      status: p.status,
      role: p.role,
      mode: p.mode,
      startedAt: p.started_at,
      startingCapital: p.starting_capital,
      usdt: bal.usdt,
      btc: bal.btc,
      markPrice,
      markStale: stale,
      btcValue,
      equity,
      exposure: equity && btcValue !== null ? btcValue / equity : null,
      netPnl: equity === null ? null : equity - p.starting_capital,
      netPnlPct: equity === null ? null : equity / p.starting_capital - 1,
      currentDrawdown: dd.current,
      maxDrawdown: dd.max,
      closedTrades: trades.length,
      winRate: m.winRate,
      avgExposure: m.avgExposure,
      fees: m.fees,
      turnover: m.turnover,
      lastDecision: last,
    };
  }

  async overview() {
    const ps = await this.engine.portfolios();
    const lastCandles = await this.db.pool.query(`SELECT venue, symbol, max(open_time) t, max(first_seen_at) seen FROM candles GROUP BY 1,2`);
    return {
      mode: config.mode,
      serverTime: Date.now(),
      engine: { version: ENGINE_VERSION, fillModel: FILL_MODEL_ID, startedAt: this.engine.startedAt, lastTickAt: this.engine.lastTickAt, nextDecisionAt: Math.floor(Date.now() / HOUR_MS) * HOUR_MS + HOUR_MS + config.decisionDelayMs },
      market: { mid: this.market.mid(), spreadBps: this.market.spreadBps(), bookTs: this.market.book?.ts ?? null, bookAgeMs: this.market.bookAgeMs(), bookStale: this.market.isBookStale(), feeds: this.market.health(), lastCandles: lastCandles.rows },
      risk: config.risk,
      costs: { feeBps: config.feeBps, extraSlippageBps: config.extraSlippageBps, backtestSlippageBps: config.backtestSlippageBps },
      portfolios: await Promise.all(ps.map((p) => this.summary(p))),
    };
  }

  /** Equity series plus BTC buy-and-hold normalized to the same starting capital (one taker fee charged). */
  async equity(id: number, range: string) {
    const p = await this.portfolio(id);
    const since = range === '1d' ? Date.now() - 24 * HOUR_MS : range === '7d' ? Date.now() - 7 * 24 * HOUR_MS : undefined;
    const all = await this.snapshots(id, undefined, 'hour');
    const pts = range === 'all' ? all : await this.snapshots(id, since);
    const first = (await this.db.pool.query(`SELECT mark_price FROM equity_snapshots WHERE portfolio_id=$1 ORDER BY ts LIMIT 1`, [id])).rows[0];
    const units = first ? (p.starting_capital * (1 - config.feeBps / 1e4)) / first.mark_price : null;
    return {
      portfolioId: id,
      startingCapital: p.starting_capital,
      range,
      points: pts.map((s) => ({ ts: s.ts, equity: s.equity, benchmark: units === null ? null : units * s.mark, exposure: (s.btc * s.mark) / s.equity })),
    };
  }

  async candles(hours: number) {
    const r = await this.db.pool.query(
      `SELECT open_time, open, high, low, close, volume, taker_buy_base FROM candles WHERE venue='binance' AND symbol='BTCUSDT' AND open_time >= $1 ORDER BY open_time`,
      [new Date(Date.now() - hours * HOUR_MS)],
    );
    const bars = r.rows.map((x) => ({ t: new Date(x.open_time).getTime(), o: x.open, h: x.high, l: x.low, c: x.close, v: x.volume, forming: false }));
    const f = this.market.forming.binance;
    if (f && (!bars.length || f.openTime > bars[bars.length - 1].t)) {
      bars.push({ t: f.openTime, o: f.open, h: f.high, l: f.low, c: this.market.mid() ?? f.close, v: f.volume, forming: true });
    }
    return bars;
  }

  async fillMarkers(id: number) {
    const r = await this.db.pool.query(
      `SELECT f.*, d.reason, d.decided_at, d.bar_open_time, d.strategy_id, o.client_order_id
       FROM fills f JOIN orders o ON o.id=f.order_id JOIN decisions d ON d.id=o.decision_id
       WHERE f.portfolio_id=$1 ORDER BY f.filled_at`,
      [id],
    );
    return r.rows;
  }

  async feed(portfolioId: number | null, limit: number) {
    const params: unknown[] = [limit];
    const where = portfolioId ? `WHERE d.portfolio_id=$2` : '';
    if (portfolioId) params.push(portfolioId);
    const d = await this.db.pool.query(
      `SELECT d.id, d.portfolio_id, p.name portfolio, d.strategy_id, d.bar_open_time, d.decided_at, d.action, d.signal, d.reason, d.conditions, d.inputs,
              o.status order_status, o.status_reason, o.client_order_id,
              f.qty, f.price, f.fee, f.fee_asset, f.fee_usdt, f.filled_at, f.slippage_bps, f.latency_ms
       FROM decisions d JOIN portfolios p ON p.id=d.portfolio_id
       LEFT JOIN orders o ON o.decision_id=d.id LEFT JOIN fills f ON f.order_id=o.id
       ${where} ORDER BY d.decided_at DESC, d.portfolio_id LIMIT $1`,
      params,
    );
    const ev = await this.db.pool.query(`SELECT id, ts, level, kind, message FROM system_events ORDER BY ts DESC LIMIT $1`, [Math.min(limit, 50)]);
    return { decisions: d.rows, events: ev.rows };
  }

  async state(id: number) {
    const p = await this.portfolio(id);
    const s = getStrategy(p.strategy_id);
    const bal = await this.engine.balance(id);
    const last = (await this.db.pool.query(`SELECT * FROM decisions WHERE portfolio_id=$1 ORDER BY bar_open_time DESC LIMIT 1`, [id])).rows[0] ?? null;
    const mid = this.market.mid();
    const bid = this.market.book?.bids[0]?.[0] ?? null;
    let position = null;
    if (mid !== null) {
      const pos = this.engine.positionOf(bal, mid);
      if (pos) {
        const cost = (await this.db.pool.query(`SELECT f.quote_qty FROM fills f WHERE f.portfolio_id=$1 AND f.side='BUY' ORDER BY f.filled_at DESC LIMIT 1`, [id])).rows[0]?.quote_qty ?? pos.qty * pos.entryPrice;
        const liq = bid === null ? null : pos.qty * bid * (1 - config.feeBps / 1e4);
        position = {
          qty: pos.qty,
          entryPrice: pos.entryPrice,
          entryTime: pos.entryTime,
          stopPrice: pos.stopPrice,
          markPrice: mid,
          costUsdt: cost,
          unrealizedPnl: pos.qty * mid - cost,
          unrealizedPnlPct: (pos.qty * mid) / cost - 1,
          liquidationValue: liq, // at best bid after one taker fee
        };
      }
    }
    return {
      portfolio: { id: p.id, name: p.name, status: p.status, strategyId: s.id, strategyName: s.name, description: s.description, params: s.params },
      lastDecision: last,
      provisional: await this.engine.provisional(p).catch(() => null),
      position,
      nextDecisionAt: Math.floor(Date.now() / HOUR_MS) * HOUR_MS + HOUR_MS + config.decisionDelayMs,
    };
  }

  async comparison() {
    const ps = await this.engine.portfolios();
    const forward = await Promise.all(ps.map((p) => this.summary(p)));
    const curves = await Promise.all(ps.map(async (p) => ({ id: p.id, name: p.name, points: (await this.snapshots(p.id, undefined, 'hour')).map((s) => [s.ts, s.equity]) })));
    const bt = await this.db.pool.query(
      `SELECT DISTINCT ON (strategy_id, period) id, strategy_id, period, start_time, end_time, cost_model, metrics, equity, created_at
       FROM backtest_runs ORDER BY strategy_id, period, created_at DESC`,
    );
    const baseline = ps.find((p) => p.role === 'baseline');
    const divergences = [];
    if (baseline) {
      for (const p of ps.filter((x) => x.id !== baseline.id)) {
        const r = await this.db.pool.query(
          `SELECT a.bar_open_time, a.action base_action, a.reason base_reason, b.action other_action, b.reason other_reason
           FROM decisions a JOIN decisions b ON a.bar_open_time=b.bar_open_time
           WHERE a.portfolio_id=$1 AND b.portfolio_id=$2 AND a.action <> b.action ORDER BY a.bar_open_time DESC LIMIT 20`,
          [baseline.id, p.id],
        );
        const both = await this.db.pool.query(`SELECT count(*)::int n FROM decisions a JOIN decisions b ON a.bar_open_time=b.bar_open_time WHERE a.portfolio_id=$1 AND b.portfolio_id=$2`, [baseline.id, p.id]);
        const fb = forward.find((x) => x.id === baseline.id)!;
        const fo = forward.find((x) => x.id === p.id)!;
        divergences.push({
          baselineId: baseline.id,
          otherId: p.id,
          other: p.name,
          sharedDecisions: both.rows[0].n,
          differing: r.rowCount,
          pnlDifference: fo.netPnl !== null && fb.netPnl !== null ? fo.netPnl - fb.netPnl : null,
          modelCostUsd: 0, // no model-assisted portfolio yet
          recent: r.rows,
        });
      }
    }
    return { forward, curves, backtests: bt.rows, divergences };
  }
}
