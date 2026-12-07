import { Injectable } from '@nestjs/common';
import { config } from '../config';
import { DbService } from '../db/db.service';
import { EngineService, ENGINE_VERSION, FILL_MODEL_ID, PortfolioRow } from '../engine/engine.service';
import { ClosedTrade, computeMetrics, drawdowns, EquityPoint, LotTracker } from '../engine/metrics';
import { MarketDataService } from '../market/market-data.service';
import { PERIODS } from '../backtest/periods';
import { lotTarget, lotTargetPrice, levelPrice, trailingHigh } from '../strategy/ladder';
import { ALL_STRATEGIES, getLadder, getStrategyMeta, isLadder, RESEARCH } from '../strategy/registry';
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

  /** Round trips and the open lot, with the same average-cost accounting the backtest uses. */
  private lots(fills: FillRow[]): { trades: ClosedTrade[]; open: LotTracker } {
    const lot = new LotTracker();
    const trades: ClosedTrade[] = [];
    for (const f of fills) {
      const t = lot.apply({ side: f.side, qty: f.qty, price: f.price, quoteQty: f.quote_qty, fee: f.fee, feeUsdt: f.fee_usdt, ts: f.filled_at.getTime() });
      if (t) trades.push(t);
    }
    return { trades, open: lot };
  }

  private closedTrades(fills: FillRow[]): ClosedTrade[] {
    return this.lots(fills).trades;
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
    const s = getStrategyMeta(p.strategy_id);
    const lots = s.kind === 'ladder' ? await this.lotSummary(p.id, markPrice) : null;
    return {
      id: p.id,
      name: p.name,
      strategyId: p.strategy_id,
      strategyName: s.name,
      strategyDescription: s.description,
      version: s.version,
      status: p.status,
      archived: p.status === 'archived',
      archivedAt: p.archived_at ?? null,
      archivedNote: p.archived_note ?? null,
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
      closedTrades: lots ? lots.closedLots : trades.length,
      fills: fills.length,
      kind: s.kind,
      lots,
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

  /** Ladder portfolios: lot counts and P&L split from the lots ledger (open lots marked at `mark`). */
  private async lotSummary(portfolioId: number, mark: number | null) {
    const r = await this.db.pool.query(`SELECT * FROM lots WHERE portfolio_id=$1 ORDER BY entry_time`, [portfolioId]);
    const closed = r.rows.filter((x) => x.status === 'CLOSED');
    const open = r.rows.filter((x) => x.status === 'OPEN');
    const holds = closed.map((x) => (new Date(x.exit_time).getTime() - new Date(x.entry_time).getTime()) / HOUR_MS);
    const now = Date.now();
    return {
      closedLots: closed.length,
      openLots: open.length,
      realizedPnl: closed.reduce((a, x) => a + x.realized_pnl, 0),
      unrealizedPnl: mark === null ? null : open.reduce((a, x) => a + x.qty_net * mark - x.cost_usdt, 0),
      deployedUsdt: open.reduce((a, x) => a + x.cost_usdt, 0),
      avgHoldHoursClosed: holds.length ? holds.reduce((a, b) => a + b, 0) / holds.length : null,
      oldestOpenAgeHours: open.length ? (now - Math.min(...open.map((x) => new Date(x.entry_time).getTime()))) / HOUR_MS : null,
    };
  }

  /** Open lots with live P&L, age and current exit target; ladder levels and the next eligible buy. */
  private async ladderView(p: PortfolioRow, mid: number | null) {
    const s = getLadder(p.strategy_id);
    const lots = await this.engine.openLots(p.id);
    const st = await this.engine.ladderState(p.id);
    const costs = this.engine.ladderCosts();
    const now = Date.now();
    // R in force: frozen while lots are open; otherwise the trailing high as of the last closed bar.
    let reference = lots.length && st?.reference ? st.reference : null;
    if (reference === null) {
      const lastOpen = Math.floor(now / HOUR_MS) * HOUR_MS - HOUR_MS;
      const bars = await this.engine.loadLadderBars(s.lookback, lastOpen);
      reference = bars.length ? trailingHigh(bars, s.ladder.refHours) : null;
    }
    const armed = lots.length && st ? st.armed : Array(s.ladder.levels).fill(true);
    const levels = reference === null ? [] : Array.from({ length: s.ladder.levels }, (_, i) => {
      const lv = i + 1;
      const lot = lots.find((l) => l.level === lv);
      return { level: lv, price: levelPrice(s.ladder, reference!, lv), armed: !lot && armed[i], openLotId: lot?.id ?? null };
    });
    const ref = mid;
    const eligible = levels.filter((l) => l.armed && (ref === null || l.price < ref)).sort((a, b) => b.price - a.price)[0] ?? null;
    return {
      reference,
      referenceFrozen: lots.length > 0,
      lotUsdt: s.ladder.lotUsdt,
      costs,
      levels,
      nextBuy: eligible ? { level: eligible.level, price: eligible.price, distancePct: ref === null ? null : eligible.price / ref - 1 } : null,
      lots: lots.map((l) => {
        const age = (now - l.entryTime) / HOUR_MS;
        const tgt = lotTarget(s.ladder, age);
        const nextAging = s.ladder.aging.find((a) => a.afterHours > age) ?? null;
        return {
          id: l.id,
          level: l.level,
          entryTime: l.entryTime,
          entryPrice: l.entryPrice,
          qty: l.qtyNet,
          cost: l.cost,
          ageHours: age,
          marketValue: mid === null ? null : l.qtyNet * mid,
          unrealizedPnl: mid === null ? null : l.qtyNet * mid - l.cost,
          unrealizedPnlPct: mid === null ? null : (l.qtyNet * mid) / l.cost - 1,
          targetPct: tgt,
          targetPrice: lotTargetPrice(l, tgt, costs),
          nextTargetChange: nextAging ? { inHours: nextAging.afterHours - age, targetPct: nextAging.target } : null,
        };
      }),
    };
  }

  async state(id: number) {
    const p = await this.portfolio(id);
    const s = getStrategyMeta(p.strategy_id);
    const bal = await this.engine.balance(id);
    const last = (await this.db.pool.query(`SELECT * FROM decisions WHERE portfolio_id=$1 ORDER BY bar_open_time DESC LIMIT 1`, [id])).rows[0] ?? null;
    const mid = this.market.mid();
    const bid = this.market.book?.bids[0]?.[0] ?? null;
    let position = null;
    const ladder = isLadder(p.strategy_id) ? await this.ladderView(p, mid) : null;
    if (mid !== null && !ladder) {
      const pos = this.engine.positionOf(bal, mid);
      if (pos) {
        const open = this.lots(await this.fills(id)).open;
        const cost = open.cost > 0 ? open.cost : pos.qty * pos.entryPrice; // remaining cost basis incl. buy fees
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
      ladder,
      markStale: this.market.isBookStale(),
      nextDecisionAt: Math.floor(Date.now() / HOUR_MS) * HOUR_MS + HOUR_MS + config.decisionDelayMs,
    };
  }

  /**
   * Backtest results per starting capital and period: what the capital became, from the pre-registered (`primary`)
   * runs, plus 2x-slippage stress runs and a BTC buy-and-hold curve on the same capital. Every run carries its capital;
   * the dashboard shows one capital at a time and must never mix them. Holdout is never run here.
   */
  async backtests() {
    const runs = await this.db.pool.query(
      `SELECT DISTINCT ON (strategy_id, period, kind, capital) strategy_id, period, kind, variant, capital, start_time, end_time, cost_model, metrics, equity, created_at
       FROM backtest_runs WHERE kind IN ('primary','stress') ORDER BY strategy_id, period, kind, capital, created_at DESC`,
    );
    const known = new Map(ALL_STRATEGIES.map((s) => [s.id, s]));
    const capitals = config.spotBacktestCapitals;
    // buyHold[capital][period] = BTC buy & hold of that capital, no costs, 6-hourly points.
    const buyHold: Record<string, Record<string, [number, number][]>> = {};
    for (const [period, [start, end]] of Object.entries(PERIODS)) {
      if (period === 'holdout') continue;
      const r = await this.db.pool.query(
        `SELECT open_time, close FROM candles WHERE venue='binance' AND symbol='BTCUSDT' AND open_time >= $1 AND open_time < $2
         AND (open_time = $1 OR extract(hour FROM open_time AT TIME ZONE 'UTC')::int % 6 = 5) ORDER BY open_time`,
        [new Date(start), new Date(end)],
      );
      const first = r.rows[0]?.close; // first bar of the period, same base as the backtest's buy & hold
      for (const cap of capitals) {
        buyHold[cap] ??= {};
        buyHold[cap][period] = first ? [[start, cap], ...r.rows.map((x): [number, number] => [new Date(x.open_time).getTime() + HOUR_MS, (cap * x.close) / first])] : [];
      }
    }
    const out = runs.rows.filter((r) => r.kind === 'primary' && known.has(r.strategy_id) && capitals.includes(r.capital));
    const stress = runs.rows.filter((r) => r.kind === 'stress');
    return {
      capitals,
      primaryCapital: capitals[0],
      costs: { feeBps: config.feeBps, slippageBps: config.backtestSlippageBps, fill: 'next 1h open ± slippage', minOrder: 'qty floored to 0.00001 BTC; orders below 5 USDT not sent' },
      periods: Object.entries(PERIODS).map(([k, [a, b]]) => ({ key: k, start: a, end: b, status: k === 'holdout' ? 'reserved' : 'run' })),
      runs: out.map((r) => {
        const s = known.get(r.strategy_id)!;
        const st = stress.find((x) => x.strategy_id === r.strategy_id && x.period === r.period && x.capital === r.capital);
        const research = RESEARCH[r.strategy_id] ?? null;
        return {
          strategyId: r.strategy_id,
          name: s.name,
          description: s.description,
          tag: research?.tag ?? null,
          verdict: research?.verdict ?? null,
          verdictNote: research?.note ?? null,
          capital: r.capital,
          period: r.period,
          createdAt: r.created_at,
          metrics: r.metrics,
          equity: r.equity,
          stress: st ? { variant: st.variant, netReturn: st.metrics.netReturn, exposureMatched: st.metrics.benchmarks?.exposureMatched ?? null } : null,
        };
      }),
      buyHold,
    };
  }

  async comparison() {
    const ps = await this.engine.portfolios();
    const forward = await Promise.all(ps.map((p) => this.summary(p)));
    const curves = await Promise.all(ps.map(async (p) => ({ id: p.id, name: p.name, points: (await this.snapshots(p.id, undefined, 'hour')).map((s) => [s.ts, s.equity]) })));
    const bt = await this.db.pool.query(
      `SELECT DISTINCT ON (strategy_id, period) id, strategy_id, period, start_time, end_time, cost_model, metrics, equity, created_at
       FROM backtest_runs WHERE kind = 'primary' ORDER BY strategy_id, period, created_at DESC`,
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
