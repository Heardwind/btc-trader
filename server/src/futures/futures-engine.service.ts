import { Injectable, Logger } from '@nestjs/common';
import { PoolClient } from 'pg';
import { loadCandles } from '../db/candles';
import { DbService } from '../db/db.service';
import { walkBook } from '../engine/fill-model';
import { floorHour } from '../market/clients';
import { HOUR_MS } from '../strategy/types';
import { FuturesMarketService } from './futures-market.service';
import { fundingAmount, liquidationPrice, Side, sizeEntry } from './rules';
import { applySides, F1, F2, FutStrategy, futStrategy, Sides, Target } from './strategies';

export const FUT_PAPER_CAPITALS = [90, 50, 20]; // independent accounts per size; 90 is the pre-registered size
export const FUT_EXTRA_SLIP_BPS = 1; // on top of walking the live USDⓈ-M book (same as the spot engine)
const DECISION_DELAY_MS = 30_000;
const DECISION_DEADLINE_MS = 5 * 60_000;
const MAX_LAG_MS = 15 * 60_000;

const SIDES_LABEL: Record<Sides, string> = { long_flat: 'long/flat', long_short: 'long/short' };
/**
 * Independent paper accounts: 3 sizes × 2 strategies × 2 side sets × 2 caps. Leverage equals the cap and is never
 * raised to make an order fit: an order below the exchange minimum or beyond free collateral is skipped.
 */
export const FUT_ACCOUNTS = FUT_PAPER_CAPITALS.flatMap((capital) =>
  [F1, F2].flatMap((s) =>
    ([1, 2] as const).flatMap((cap) =>
      (['long_flat', 'long_short'] as Sides[]).map((sides) => ({ name: `${s.label} · ${SIDES_LABEL[sides]} · ${cap}× · ${capital} USDT`, strategyId: s.id, sides, cap, capital })),
    ),
  ),
);

export interface FutAccountRow {
  id: number;
  name: string;
  strategy_id: string;
  sides: Sides;
  cap: number;
  leverage: number;
  status: string;
  starting_capital: number;
  wallet: number;
  started_at: Date;
}

export interface FutPositionRow {
  id: string;
  account_id: number;
  side: 'LONG' | 'SHORT';
  status: string;
  qty: number;
  entry_price: number;
  entry_time: Date;
  margin: number;
  liq_price: number;
  entry_fee: number;
  funding: number;
}

const sgn = (s: 'LONG' | 'SHORT'): Side => (s === 'LONG' ? 1 : -1);

/**
 * Hourly paper engine for the futures accounts. Same timing as the spot engine (decide ≥ 30 s after the close,
 * one decision per account per bar, idempotent client order ids), fills walk the live USDⓈ-M book + 1 bp, taker
 * fee on notional, funding applied at each published settlement to positions open at that instant, isolated-margin
 * liquidation checked against the live mark price. PAPER only: no exchange credentials exist in this code base.
 */
@Injectable()
export class FuturesEngineService {
  private readonly log = new Logger(FuturesEngineService.name);
  private timers: NodeJS.Timeout[] = [];
  private busy = false;
  private lastDecided = new Map<number, number>();
  now: () => number = () => Date.now();

  constructor(private readonly db: DbService, private readonly market: FuturesMarketService) {}

  async seed() {
    for (const a of FUT_ACCOUNTS) {
      await this.db.pool.query(
        `INSERT INTO futures_accounts (name, strategy_id, sides, cap, leverage, status, starting_capital, wallet) VALUES ($1,$2,$3,$4,$5,'testing',$6,$6) ON CONFLICT (name) DO NOTHING`,
        [a.name, a.strategyId, a.sides, a.cap, a.cap, a.capital],
      );
    }
    const r = await this.db.pool.query(`SELECT account_id, max(bar_open_time) t FROM futures_decisions GROUP BY 1`);
    for (const x of r.rows) this.lastDecided.set(x.account_id, new Date(x.t).getTime());
  }

  async start() {
    await this.seed();
    this.timers.push(setInterval(() => void this.tick().catch((e) => this.log.error(e)), 5_000));
    this.timers.push(setInterval(() => void this.monitor().catch((e) => this.log.error(e)), 15_000));
    this.timers.push(setInterval(() => void this.snapshot().catch((e) => this.log.error(e)), 60_000));
    void this.monitor();
  }

  stop() {
    this.timers.forEach(clearInterval);
  }

  async accounts(): Promise<FutAccountRow[]> {
    return (await this.db.pool.query(`SELECT * FROM futures_accounts ORDER BY id`)).rows;
  }

  async openPosition(accountId: number, c?: PoolClient): Promise<FutPositionRow | null> {
    return (await (c ?? this.db.pool).query(`SELECT * FROM futures_positions WHERE account_id=$1 AND status='OPEN'`, [accountId])).rows[0] ?? null;
  }

  unrealized(p: FutPositionRow | null, mark: number) {
    return p ? sgn(p.side) * p.qty * (mark - p.entry_price) : 0;
  }

  // ------------------------------------------------------------------ decisions

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const barOpen = floorHour(this.now()) - HOUR_MS;
      if (this.now() < barOpen + HOUR_MS + DECISION_DELAY_MS) return;
      for (const a of await this.accounts()) {
        if (a.status !== 'testing') continue;
        if ((this.lastDecided.get(a.id) ?? 0) >= barOpen) continue;
        if (barOpen + HOUR_MS <= new Date(a.started_at).getTime()) continue;
        try {
          await this.decide(a, barOpen);
        } catch (e) {
          this.log.error(`futures decision failed for ${a.name}: ${(e as Error).stack}`);
          await this.db.event('error', 'futures_decision_error', `Futures decision for ${a.name} failed: ${(e as Error).message}`);
          this.lastDecided.set(a.id, barOpen);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private async record(c: PoolClient | null, a: FutAccountRow, barOpen: number, target: Target, action: string, reason: string, inputs: unknown, sizing: unknown = null): Promise<string | null> {
    const r = await (c ?? this.db.pool).query(
      `INSERT INTO futures_decisions (account_id, bar_open_time, decided_at, target, action, reason, inputs, sizing) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (account_id, bar_open_time) DO NOTHING RETURNING id`,
      [a.id, new Date(barOpen), new Date(this.now()), target, action, reason, JSON.stringify(inputs), sizing ? JSON.stringify(sizing) : null],
    );
    this.lastDecided.set(a.id, barOpen);
    return r.rows[0]?.id ?? null;
  }

  async decide(a: FutAccountRow, barOpen: number) {
    const s: FutStrategy | undefined = futStrategy(a.strategy_id);
    if (!s) throw new Error(`unknown futures strategy ${a.strategy_id}`);
    const close = barOpen + HOUR_MS;
    const from = barOpen - (s.lookbackHours - 1) * HOUR_MS;
    const perp = await loadCandles(this.db.pool, 'binance_um', 'BTCUSDT', from, close);
    const complete = perp.length === s.lookbackHours && perp[perp.length - 1].openTime === barOpen;
    if (!complete) {
      if (this.now() < close + DECISION_DEADLINE_MS) return; // wait for the candle sync
      await this.record(null, a, barOpen, 0, 'MISSED', `perpetual candles incomplete (${perp.length}/${s.lookbackHours} bars) by the decision deadline`, { bars: perp.length });
      return;
    }
    const pos = await this.openPosition(a.id);
    const premBars = await loadCandles(this.db.pool, 'binance_um_premium', 'BTCUSDT', from, close);
    const pm = new Map(premBars.map((b) => [b.openTime, b.close]));
    const raw = s.evaluate({ perp, premium: perp.map((b) => pm.get(b.openTime) ?? null), position: pos ? { side: sgn(pos.side), entryTime: new Date(pos.entry_time).getTime() } : null, now: close });
    if (!raw.decide) {
      this.lastDecided.set(a.id, barOpen);
      return;
    }
    const d = applySides(raw, a.sides);
    const cur: Target = pos ? sgn(pos.side) : 0;
    if (this.now() - close > MAX_LAG_MS) {
      await this.record(null, a, barOpen, d.target, 'MISSED', `engine was offline: decision ${Math.round((this.now() - close) / 60_000)} min after the close; not traded late`, d.inputs);
      return;
    }
    if (d.target === cur) {
      await this.record(null, a, barOpen, d.target, cur === 0 ? 'FLAT' : 'HOLD', d.reason, d.inputs);
      return;
    }
    await this.execute(a, barOpen, d.target, d.reason, d.inputs, pos);
  }

  /** Close and/or open at the live book in one transaction with the decision record. */
  async execute(a: FutAccountRow, barOpen: number, target: Target, reason: string, inputs: unknown, pos: FutPositionRow | null) {
    const book = await this.market.freshBook();
    const pi = await this.market.freshPremium();
    const rules = this.market.rules;
    const fee = rules.takerFeeRate;
    const slip = FUT_EXTRA_SLIP_BPS / 1e4;
    const bid = book.bids[0][0];
    const ask = book.asks[0][0];
    const mid = (bid + ask) / 2;
    await this.db.tx(async (c) => {
      const acc = (await c.query(`SELECT * FROM futures_accounts WHERE id=$1 FOR UPDATE`, [a.id])).rows[0] as FutAccountRow;
      let wallet = acc.wallet;
      const open = await this.openPosition(a.id, c);
      if (open?.id !== pos?.id) throw new Error('position changed concurrently');
      const notes: string[] = [];
      let action = target === 0 ? 'CLOSE' : open ? 'FLIP' : target > 0 ? 'OPEN_LONG' : 'OPEN_SHORT';
      let sizingOut: unknown = null;
      const decisionId = await this.record(c, a, barOpen, target, action, reason, inputs);
      if (!decisionId) return; // already decided (idempotent)
      let leg = 0;
      const fill = async (positionId: string, side: 'BUY' | 'SELL', reduceOnly: boolean, qty: number, price: number) => {
        await c.query(
          `INSERT INTO futures_fills (account_id, position_id, decision_id, client_order_id, side, reduce_only, qty, price, notional, fee, ref_bid, ref_ask, mark_price, slippage_bps, book_ts, filled_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [a.id, positionId, decisionId, `paperfut-${a.id}-${decisionId}-${leg++}`, side, reduceOnly, qty, price, qty * price, qty * price * fee, bid, ask, pi.markPrice, ((price - mid) / mid) * 1e4 * (side === 'BUY' ? 1 : -1), new Date(book.ts), new Date(book.ts)],
        );
      };
      if (open) {
        const side = sgn(open.side);
        const vwap = walkBook(side > 0 ? book.bids : book.asks, open.qty);
        if (vwap === null) throw new Error('insufficient depth to close');
        const px = vwap * (1 - side * slip);
        const exitFee = open.qty * px * fee;
        const pricePnl = side * open.qty * (px - open.entry_price);
        wallet += pricePnl - exitFee;
        await fill(open.id, side > 0 ? 'SELL' : 'BUY', true, open.qty, px);
        await c.query(
          `UPDATE futures_positions SET status='CLOSED', exit_price=$2, exit_time=$3, exit_fee=$4, price_pnl=$5, realized_pnl=$5 - entry_fee - $4 + funding, exit_decision=$6, exit_reason='signal' WHERE id=$1`,
          [open.id, px, new Date(book.ts), exitFee, pricePnl, decisionId],
        );
        notes.push(`closed ${open.side.toLowerCase()} ${open.qty} BTC at ${px.toFixed(1)} (price P&L ${pricePnl.toFixed(2)}, fee ${exitFee.toFixed(4)} USDT)`);
      }
      if (target !== 0) {
        const side = target as Side;
        const ref = side > 0 ? ask : bid;
        const z = sizeEntry({ price: ref, equity: wallet, free: wallet, cap: a.cap, leverage: a.leverage, rules });
        sizingOut = z;
        let skip = z.ok ? null : z.reason;
        let px = 0;
        if (!skip) {
          const vwap = walkBook(side > 0 ? book.asks : book.bids, z.qty);
          if (vwap === null) skip = 'insufficient depth in the book snapshot';
          else {
            px = vwap * (1 + side * slip);
            const notional = z.qty * px;
            if (notional < rules.minNotional) skip = `at fill ${z.qty} BTC × ${px.toFixed(1)} = ${notional.toFixed(2)} USDT < ${rules.minNotional} USDT minimum`;
            else if (notional / a.leverage + notional * fee > wallet + 1e-9) skip = `at fill margin + fee ${(notional / a.leverage + notional * fee).toFixed(2)} USDT > free collateral ${wallet.toFixed(2)} USDT`;
          }
        }
        if (skip) {
          if (z.ok) sizingOut = { ...z, ok: false, reason: skip, skipKind: skip.includes('minimum') ? 'minimum' : skip.includes('margin') ? 'margin' : 'liquidity' };
          action = open ? 'CLOSE' : 'SKIP';
          notes.push(`${side > 0 ? 'long' : 'short'} entry SKIPPED: ${skip}`);
        } else {
          const notional = z.qty * px;
          const margin = notional / a.leverage;
          const entryFee = notional * fee;
          wallet -= entryFee;
          const liq = liquidationPrice(side, z.qty, px, margin, rules.maintMarginRate);
          const p = await c.query(
            `INSERT INTO futures_positions (account_id, side, status, qty, entry_price, entry_time, margin, liq_price, entry_fee, entry_decision) VALUES ($1,$2,'OPEN',$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [a.id, side > 0 ? 'LONG' : 'SHORT', z.qty, px, new Date(book.ts), margin, liq, entryFee, decisionId],
          );
          await fill(p.rows[0].id, side > 0 ? 'BUY' : 'SELL', false, z.qty, px);
          notes.push(`opened ${side > 0 ? 'long' : 'short'} ${z.qty} BTC at ${px.toFixed(1)}: notional ${notional.toFixed(2)}, isolated margin ${margin.toFixed(2)} at ${a.leverage}×, fee ${entryFee.toFixed(4)}, liquidation ${liq ? liq.toFixed(1) : 'none'}`);
        }
      }
      await c.query(`UPDATE futures_accounts SET wallet=$2 WHERE id=$1`, [a.id, wallet]);
      await c.query(`UPDATE futures_decisions SET action=$2, reason=$3, sizing=$4 WHERE id=$1`, [decisionId, action, `${reason}. ${notes.join('; ')}.`, sizingOut ? JSON.stringify(sizingOut) : null]);
      const after = await this.openPosition(a.id, c);
      await c.query(
        `INSERT INTO futures_equity (account_id, ts, equity, wallet, unrealized, mark_price) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (account_id, ts) DO UPDATE SET equity=EXCLUDED.equity, wallet=EXCLUDED.wallet, unrealized=EXCLUDED.unrealized, mark_price=EXCLUDED.mark_price`,
        [a.id, new Date(book.ts), wallet + this.unrealized(after, pi.markPrice), wallet, this.unrealized(after, pi.markPrice), pi.markPrice],
      );
    });
  }

  // ------------------------------------------------------------------ funding, liquidation, equity

  /** Apply every published settlement to positions that were open at that instant (once: PK on position+time). */
  async applyFunding() {
    const r = await this.db.pool.query(
      `SELECT p.id pid, p.account_id, p.side, p.qty, p.status, p.margin, p.entry_price, f.funding_time, f.funding_rate, f.mark_price
       FROM funding_rates f JOIN futures_positions p ON p.entry_time < f.funding_time AND (p.exit_time IS NULL OR p.exit_time > f.funding_time)
       WHERE f.symbol='BTCUSDT' AND p.status <> 'LIQUIDATED' AND f.funding_time <= $1
         AND NOT EXISTS (SELECT 1 FROM futures_funding x WHERE x.position_id=p.id AND x.funding_time=f.funding_time)
       ORDER BY f.funding_time`,
      [new Date(this.now())],
    );
    for (const x of r.rows) {
      const ft = new Date(x.funding_time).getTime();
      let mark: number | null = x.mark_price;
      if (!mark) {
        const m = await loadCandles(this.db.pool, 'binance_um_mark', 'BTCUSDT', floorHour(ft), floorHour(ft) + HOUR_MS);
        mark = m[0]?.open ?? this.market.mark()?.price ?? null;
      }
      if (!mark) continue;
      const amt = fundingAmount(sgn(x.side), x.qty, mark, x.funding_rate);
      await this.db.tx(async (c) => {
        const ins = await c.query(`INSERT INTO futures_funding (account_id, position_id, funding_time, rate, mark_price, amount) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [x.account_id, x.pid, x.funding_time, x.funding_rate, mark, amt]);
        if (!ins.rowCount) return;
        await c.query(`UPDATE futures_accounts SET wallet = wallet + $2 WHERE id=$1`, [x.account_id, amt]);
        const p = (await c.query(`UPDATE futures_positions SET funding = funding + $2, realized_pnl = CASE WHEN status='CLOSED' THEN realized_pnl + $2 ELSE realized_pnl END WHERE id=$1 RETURNING *`, [x.pid, amt])).rows[0];
        if (p.status === 'OPEN') {
          const rules = this.market.rules;
          await c.query(`UPDATE futures_positions SET liq_price=$2 WHERE id=$1`, [x.pid, liquidationPrice(sgn(p.side), p.qty, p.entry_price, p.margin + p.funding, rules.maintMarginRate)]);
        }
      });
    }
  }

  /** Isolated-margin liquidation at the live mark: the whole isolated margin (margin + funding) is lost. */
  async checkLiquidations(mark: number) {
    const r = await this.db.pool.query(`SELECT * FROM futures_positions WHERE status='OPEN'`);
    for (const p of r.rows as FutPositionRow[]) {
      const side = sgn(p.side);
      if (!(p.liq_price > 0) || (side > 0 ? mark > p.liq_price : mark < p.liq_price)) continue;
      await this.db.tx(async (c) => {
        const lost = p.margin + p.funding;
        await c.query(`UPDATE futures_accounts SET wallet = wallet - $2 WHERE id=$1`, [p.account_id, lost]);
        await c.query(
          `UPDATE futures_positions SET status='LIQUIDATED', exit_price=$2, exit_time=$3, exit_fee=0, price_pnl=$4, realized_pnl=$4 - entry_fee + funding, exit_reason=$5 WHERE id=$1 AND status='OPEN'`,
          [p.id, p.liq_price, new Date(this.now()), -lost, `LIQUIDATED: mark ${mark.toFixed(1)} reached ${p.liq_price.toFixed(1)}`],
        );
      });
      await this.db.event('warn', 'futures_liquidation', `Paper futures position ${p.id} (account ${p.account_id}) liquidated at mark ${mark.toFixed(1)}`);
    }
  }

  async monitor() {
    await this.applyFunding();
    const m = this.market.mark();
    if (m && (this.market.markAgeMs() ?? Infinity) < 60_000) await this.checkLiquidations(m.price);
  }

  async snapshot() {
    const m = this.market.mark();
    if (!m || (this.market.markAgeMs() ?? Infinity) > 60_000) return;
    const ts = new Date(Math.floor(this.now() / 60_000) * 60_000);
    for (const a of await this.accounts()) {
      const p = await this.openPosition(a.id);
      const u = this.unrealized(p, m.price);
      await this.db.pool.query(`INSERT INTO futures_equity (account_id, ts, equity, wallet, unrealized, mark_price) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [a.id, ts, a.wallet + u, a.wallet, u, m.price]);
    }
  }
}
