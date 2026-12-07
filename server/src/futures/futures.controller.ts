import { Controller, Get, Injectable, Param, ParseIntPipe } from '@nestjs/common';
import { PERIODS } from '../backtest/periods';
import { loadCandles } from '../db/candles';
import { DbService } from '../db/db.service';
import { HOUR_MS } from '../strategy/types';
import { Benchmark, spotBuyHold } from './backtest';
import { FUT_EXTRA_SLIP_BPS, FuturesEngineService } from './futures-engine.service';
import { FuturesMarketService } from './futures-market.service';
import { liquidationPrice, RULES_2026_12_03, sizeEntry } from './rules';
import { futStrategy } from './strategies';

const CAPITAL = 90; // pre-registered account size
const CAPITALS = [20, 50, 90];

@Injectable()
export class FuturesReportingService {
  private benchCache: Record<number, Record<string, Benchmark>> | null = null;
  constructor(private readonly db: DbService, private readonly engine: FuturesEngineService, private readonly market: FuturesMarketService) {}

  /** What 90 USDT can trade at the latest stored rule snapshot (timestamped mark), for each cap. */
  async feasibility() {
    const snap = (await this.db.pool.query(`SELECT * FROM futures_rule_snapshots ORDER BY fetched_at DESC LIMIT 1`)).rows[0];
    const rules = snap ? { ...RULES_2026_12_03, ...snap.rules } : RULES_2026_12_03;
    const mark: number = snap?.mark_price ?? this.market.mark()?.price;
    const caps = [1, 2].map((cap) => {
      const z = sizeEntry({ price: mark, equity: CAPITAL, free: CAPITAL, cap, leverage: cap, rules });
      const liqLong = z.ok ? liquidationPrice(1, z.qty, mark, z.margin, rules.maintMarginRate) : null;
      const liqShort = z.ok ? liquidationPrice(-1, z.qty, mark, z.margin, rules.maintMarginRate) : null;
      return { ...z, exposure: z.ok ? z.notional / CAPITAL : 0, liqLong, liqShort, maxBtcPriceFor1Step: (cap * CAPITAL) / rules.minQty / (1 + cap * rules.takerFeeRate) };
    });
    const byCapital = Object.fromEntries(
      CAPITALS.map((capital) => [
        capital,
        [1, 2].map((cap) => {
          const z = sizeEntry({ price: mark, equity: capital, free: capital, cap, leverage: cap, rules });
          return { ...z, exposure: z.ok ? z.notional / capital : 0 };
        }),
      ]),
    );
    return {
      capital: CAPITAL,
      byCapital,
      snapshotAt: snap?.fetched_at ?? null,
      markPrice: mark,
      markTime: snap?.mark_time ?? null,
      rules,
      caps,
      // Price bands where one 0.001 step is invalid or unfundable for a 90 USDT account at 1×.
      notes: [
        `At 1×, 0.001 BTC needs BTC ≤ ${(CAPITAL / 0.001 / (1 + rules.takerFeeRate)).toFixed(0)} USDT (margin + opening fee within 90 USDT).`,
        `Between ${(CAPITAL / 0.002 / (1 + rules.takerFeeRate)).toFixed(0)} and ${(rules.minNotional / 0.001).toFixed(0)} USDT, 0.001 BTC is below the ${rules.minNotional} USDT minimum notional and 0.002 BTC is unfundable at 1×: such orders are skipped.`,
      ],
    };
  }

  /** Spot buy & hold with the same starting capital, per capital and period. */
  private async benchmarks() {
    if (this.benchCache) return this.benchCache;
    const out: Record<number, Record<string, Benchmark>> = {};
    let complete = true;
    for (const period of ['dev', 'validation'] as const) {
      const [start, end] = PERIODS[period];
      const spot = await loadCandles(this.db.pool, 'binance', 'BTCUSDT', start, end);
      if (!spot.length) complete = false;
      for (const capital of CAPITALS) if (spot.length) (out[capital] ??= {})[period] = spotBuyHold(spot, { start, end, capital, feeBps: 10, slipBps: 3 });
    }
    if (complete) this.benchCache = out;
    return out;
  }

  async backtests() {
    const r = await this.db.pool.query(`SELECT id, capital, strategy_id, sides, cap, period, kind, variant, cost_model, metrics, CASE WHEN kind='primary' THEN equity END equity, skips, created_at FROM futures_backtests ORDER BY id`);
    const bench = await this.benchmarks();
    return {
      capital: CAPITAL,
      capitals: [...new Set<number>(r.rows.map((x) => x.capital))].sort((a, b) => a - b),
      periods: Object.entries(PERIODS).map(([k, [a, b]]) => ({ key: k, start: a, end: b, status: k === 'holdout' ? 'reserved' : 'run' })),
      costModel: r.rows[0]?.cost_model ?? null,
      runs: r.rows.map((x) => {
        const s = futStrategy(x.strategy_id);
        const skips = x.skips as { reason: string; time: number; stage: string; side: string }[];
        return {
          id: x.id, capital: x.capital, strategyId: x.strategy_id, label: s?.label ?? x.strategy_id, hypothesis: s?.hypothesis ?? '', sides: x.sides, cap: x.cap, period: x.period, kind: x.kind, variant: x.variant,
          metrics: x.metrics, equity: x.equity, createdAt: x.created_at,
          skipExamples: skips.slice(0, 3),
        };
      }),
      benchmarks: Object.fromEntries(Object.entries(bench[CAPITAL] ?? {}).map(([k, b]) => [k, { ...b, cash: CAPITAL }])),
      benchmarksByCapital: Object.fromEntries(
        Object.entries(bench).map(([c, per]) => [c, Object.fromEntries(Object.entries(per).map(([k, b]) => [k, { ...b, cash: Number(c) }]))]),
      ),
    };
  }

  async paper() {
    const accounts = await this.engine.accounts();
    const m = this.market.mark();
    const out = [];
    for (const a of accounts) {
      const pos = await this.engine.openPosition(a.id);
      const u = m ? this.engine.unrealized(pos, m.price) : null;
      const agg = (await this.db.pool.query(
        `SELECT
           (SELECT COALESCE(sum(fee),0) FROM futures_fills WHERE account_id=$1) fees,
           (SELECT COALESCE(sum(amount),0) FROM futures_funding WHERE account_id=$1) funding,
           (SELECT count(*)::int FROM futures_positions WHERE account_id=$1 AND status='LIQUIDATED') liquidations,
           (SELECT count(*)::int FROM futures_positions WHERE account_id=$1 AND status<>'OPEN') closed,
           (SELECT COALESCE(sum(realized_pnl) FILTER (WHERE side='LONG'),0) FROM futures_positions WHERE account_id=$1 AND status<>'OPEN') long_realized,
           (SELECT COALESCE(sum(realized_pnl) FILTER (WHERE side='SHORT'),0) FROM futures_positions WHERE account_id=$1 AND status<>'OPEN') short_realized,
           (SELECT count(*)::int FROM futures_decisions WHERE account_id=$1 AND (action='SKIP' OR (sizing IS NOT NULL AND (sizing->>'ok')::boolean = false))) skipped,
           (SELECT count(*)::int FROM futures_decisions WHERE account_id=$1 AND sizing IS NOT NULL AND (sizing->>'ok')::boolean = false AND sizing->>'skipKind' = 'minimum') skipped_minimum,
           (SELECT count(*)::int FROM futures_decisions WHERE account_id=$1 AND sizing IS NOT NULL AND (sizing->>'ok')::boolean = false AND COALESCE(sizing->>'skipKind','margin') = 'margin') skipped_margin,
           (SELECT count(*)::int FROM futures_decisions WHERE account_id=$1 AND sizing IS NOT NULL) eligible,
           (SELECT count(*)::int FROM futures_positions WHERE account_id=$1) entries,
           (SELECT COALESCE(max(dd),0) FROM (SELECT GREATEST(max(equity) OVER (ORDER BY ts), $2) - equity dd FROM futures_equity WHERE account_id=$1) x) max_dd,
           (SELECT COALESCE(max(ddp),0) FROM (SELECT 1 - equity / NULLIF(GREATEST(max(equity) OVER (ORDER BY ts), $2), 0) ddp FROM futures_equity WHERE account_id=$1) x) max_dd_pct`,
        [a.id, a.starting_capital],
      )).rows[0];
      const last = (await this.db.pool.query(`SELECT bar_open_time, decided_at, action, reason FROM futures_decisions WHERE account_id=$1 ORDER BY bar_open_time DESC LIMIT 1`, [a.id])).rows[0] ?? null;
      const equity = u === null ? null : a.wallet + u;
      const free = a.wallet - (pos ? pos.margin + pos.funding : 0);
      const s = futStrategy(a.strategy_id)!;
      const nextDecision = s.id.startsWith('fut_tsmom') ? Math.ceil((Date.now() + 1) / (24 * HOUR_MS)) * 24 * HOUR_MS + 30_000 : Math.floor(Date.now() / HOUR_MS) * HOUR_MS + HOUR_MS + 30_000;
      const sizingNow = m && equity !== null ? sizeEntry({ price: m.price, equity, free: pos ? free : equity, cap: a.cap, leverage: a.leverage, rules: this.market.rules }) : null;
      out.push({
        id: a.id, name: a.name, strategyId: a.strategy_id, label: s.label, sides: a.sides, cap: a.cap, leverage: a.leverage, status: a.status, startedAt: a.started_at,
        startingCapital: a.starting_capital, wallet: a.wallet, equity, netPnl: equity === null ? null : equity - a.starting_capital, free,
        position: pos ? { id: pos.id, side: pos.side, qty: pos.qty, entryPrice: pos.entry_price, entryTime: pos.entry_time, margin: pos.margin, liqPrice: pos.liq_price, funding: pos.funding, entryFee: pos.entry_fee, unrealized: u } : null,
        fees: +agg.fees, funding: +agg.funding, liquidations: agg.liquidations, closed: agg.closed, longRealized: +agg.long_realized, shortRealized: +agg.short_realized, skipped: agg.skipped,
        eligibleSignals: agg.eligible, entries: agg.entries, skippedMinimum: agg.skipped_minimum, skippedMargin: agg.skipped_margin,
        maxDrawdownUsdt: +agg.max_dd, maxDrawdownPct: +agg.max_dd_pct,
        lastDecision: last, nextDecisionAt: nextDecision, sizingNow,
      });
    }
    return { mode: 'PAPER', mark: m, markAgeMs: this.market.markAgeMs(), nextFundingTime: this.market.premium?.nextFundingTime ?? null, lastFundingRate: this.market.premium?.lastFundingRate ?? null, extraSlipBps: FUT_EXTRA_SLIP_BPS, rules: this.market.rules, accounts: out };
  }

  async account(id: number) {
    const q = (sql: string) => this.db.pool.query(sql, [id]).then((r) => r.rows);
    return {
      decisions: await q(`SELECT id, bar_open_time, decided_at, target, action, reason, sizing FROM futures_decisions WHERE account_id=$1 ORDER BY bar_open_time DESC LIMIT 50`),
      positions: await q(`SELECT * FROM futures_positions WHERE account_id=$1 ORDER BY id DESC LIMIT 50`),
      fills: await q(`SELECT * FROM futures_fills WHERE account_id=$1 ORDER BY id DESC LIMIT 50`),
      funding: await q(`SELECT * FROM futures_funding WHERE account_id=$1 ORDER BY funding_time DESC LIMIT 50`),
      equity: (await q(`SELECT ts, equity FROM futures_equity WHERE account_id=$1 ORDER BY ts`)).map((r) => [new Date(r.ts).getTime(), r.equity]),
    };
  }
}

@Controller('api/futures')
export class FuturesController {
  constructor(private readonly r: FuturesReportingService) {}

  @Get('feasibility')
  feasibility() {
    return this.r.feasibility();
  }

  @Get('backtests')
  backtests() {
    return this.r.backtests();
  }

  @Get('paper')
  paper() {
    return this.r.paper();
  }

  @Get('accounts/:id')
  account(@Param('id', ParseIntPipe) id: number) {
    return this.r.account(id);
  }
}
