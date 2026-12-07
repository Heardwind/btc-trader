import { PoolClient } from 'pg';
import { LadderDef, LadderLot, LadderState } from '../strategy/ladder';
import { Bar, HOUR_MS } from '../strategy/types';
import { checkLimitOrder, floorToStep, roundToTick, SymbolRules } from './filters';
import { Leg, Ticker } from './live-planner';

/**
 * H4 lot ladders on a live account (docs/LIVE.md §2b). The strategy's own pure functions decide (evaluate at each
 * hourly close, settle after the fills), exactly as in the paper engine; this module only keeps their state in the
 * database and turns decisions into exchange orders:
 *
 *  - a lot is rebuilt from its buy order's booked fills (qty net of a BTC fee, gross USDT cost), so late fills found
 *    by reconciliation are included, each exactly once (fills are unique per trade id);
 *  - a lot's sales are the booked fills of sell orders that name it; the lot closes when what is left is below the
 *    exchange's lot step (dust stays in the account);
 *  - the decision state (reference R, armed levels) is settled only after the decision's orders are final, from the
 *    state recorded with the decision, so a crash or an unknown outcome never settles on a guess;
 *  - one decision per hourly bar; a missed bar is not replayed (the latest closed bar is decided).
 *
 * Lot size, levels, targets and aging are the registered parameters; nothing is scaled to the balance. A balance
 * below one lot waits and says how much is needed.
 */

export interface LadderRow {
  strategy_id: string;
  reference: number | null;
  reference_at: Date | null;
  armed: boolean[];
  decided_bar: Date | null;
  pending: { bar: number; state: LadderState } | null;
}

export async function ladderRow(c: PoolClient, accountId: number): Promise<LadderRow | null> {
  return (await c.query(`SELECT * FROM live_ladder_state WHERE account_id=$1`, [accountId])).rows[0] ?? null;
}

export const rowState = (r: LadderRow | null): LadderState | null =>
  r && r.reference !== null ? { reference: r.reference, referenceAt: r.reference_at ? new Date(r.reference_at).getTime() : null, armed: r.armed } : null;

export async function saveLadderRow(c: PoolClient, accountId: number, strategyId: string, st: LadderState | null, decidedBar: number | null, pending: LadderRow['pending']) {
  await c.query(
    `INSERT INTO live_ladder_state (account_id, strategy_id, reference, reference_at, armed, decided_bar, pending, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,now())
     ON CONFLICT (account_id) DO UPDATE SET strategy_id=$2, reference=$3, reference_at=$4, armed=$5, decided_bar=COALESCE($6, live_ladder_state.decided_bar), pending=$7, updated_at=now()`,
    [accountId, strategyId, st?.reference ?? null, st?.referenceAt == null ? null : new Date(st.referenceAt), JSON.stringify(st?.armed ?? []), decidedBar === null ? null : new Date(decidedBar), pending ? JSON.stringify(pending) : null],
  );
}

/** Rebuilds lots from booked fills (idempotent). */
export async function syncLadderLots(c: PoolClient, accountId: number, strategyId: string, btcRules: SymbolRules) {
  const buys = (await c.query(
    `SELECT o.id, o.ladder_level, min(f.traded_at) t, sum(f.qty) q, sum(f.quote_qty) quote,
            sum(CASE WHEN f.commission_asset='BTC' THEN f.commission ELSE 0 END) fee_btc
       FROM live_orders o JOIN live_fills f ON f.order_id=o.id
      WHERE o.account_id=$1 AND o.ladder_level IS NOT NULL AND o.side='BUY' GROUP BY o.id, o.ladder_level`, [accountId])).rows;
  for (const b of buys) {
    const net = Number(b.q) - Number(b.fee_btc);
    await c.query(
      `INSERT INTO live_ladder_lots (account_id, strategy_id, level, entry_order_id, entry_time, entry_price, qty_net, cost_usdt) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (entry_order_id) DO UPDATE SET qty_net=$7, cost_usdt=$8, entry_price=$6, updated_at=now() WHERE live_ladder_lots.qty_net <> $7 OR live_ladder_lots.cost_usdt <> $8`,
      [accountId, strategyId, b.ladder_level, b.id, b.t, Number(b.quote) / Number(b.q), net, Number(b.quote)],
    );
  }
  const sells = (await c.query(
    `SELECT o.ladder_lot_id lot, max(o.ladder_target_pct) tgt, max(f.traded_at) t, sum(f.qty) q,
            sum(f.quote_qty) - sum(CASE WHEN f.commission_asset='USDT' THEN f.commission ELSE 0 END) proceeds
       FROM live_orders o JOIN live_fills f ON f.order_id=o.id
      WHERE o.account_id=$1 AND o.ladder_lot_id IS NOT NULL AND o.side='SELL' GROUP BY o.ladder_lot_id`, [accountId])).rows;
  const step = Number(btcRules.stepSize);
  for (const s of sells) {
    await c.query(
      `UPDATE live_ladder_lots SET sold_qty=$3, proceeds_usdt=$4,
              status = CASE WHEN status='OPEN' AND qty_net - $3 < $5 THEN 'CLOSED' ELSE status END,
              exit_time = CASE WHEN qty_net - $3 < $5 THEN $6 ELSE exit_time END, exit_target_pct=$7,
              realized_pnl = CASE WHEN qty_net - $3 < $5 THEN $4 - cost_usdt ELSE NULL END, updated_at=now()
        WHERE id=$1 AND account_id=$2 AND (sold_qty <> $3 OR proceeds_usdt <> $4)`,
      [s.lot, accountId, Number(s.q), Number(s.proceeds), step, s.t, s.tgt],
    );
  }
}

/** Open lots as the strategy sees them: what is left of each lot and its share of the cost. */
export async function openLots(c: PoolClient, accountId: number): Promise<LadderLot[]> {
  const r = await c.query(`SELECT * FROM live_ladder_lots WHERE account_id=$1 AND status='OPEN' ORDER BY level`, [accountId]);
  return r.rows.map((x) => {
    const left = x.qty_net - x.sold_qty;
    return { id: String(x.id), level: x.level, qtyNet: left, cost: x.cost_usdt * (left / x.qty_net), entryTime: new Date(x.entry_time).getTime(), entryPrice: x.entry_price };
  });
}

/** Exchange legs for a ladder decision (exits first). Legs that fail the exchange filters are returned as skips. */
export function ladderLegs(
  s: LadderDef,
  r: ReturnType<LadderDef['evaluate']>,
  lots: LadderLot[],
  btc: SymbolRules,
  t: Ticker,
  avgPrice: number | null,
  maxSlippageBps: number,
  feeRate: number,
  buyBlocked: string | null,
  maxOrderUsdt: number | null,
): { legs: Leg[]; skipped: { what: string; reason: string }[] } {
  const slip = maxSlippageBps / 1e4;
  const legs: Leg[] = [];
  const skipped: { what: string; reason: string }[] = [];
  const add = (leg: Leg) => {
    const chk = checkLimitOrder(btc, leg.side, leg.quantity, leg.price, avgPrice);
    if (!chk.ok) skipped.push({ what: leg.why, reason: chk.reason });
    else if (maxOrderUsdt !== null && leg.estNotionalUsdt > maxOrderUsdt) skipped.push({ what: leg.why, reason: `order of ${leg.estNotionalUsdt.toFixed(2)} USDT exceeds the ${maxOrderUsdt} USDT per-order limit` });
    else legs.push(leg);
  };
  for (const e of r.exits) {
    const lot = lots.find((l) => l.id === e.lotId)!;
    const price = roundToTick(t.bid * (1 - slip), btc.tickSize, 'down');
    const qty = floorToStep(lot.qtyNet, btc.stepSize);
    const n = Number(qty) * Number(price);
    add({ purpose: 'ladder_sell', symbol: 'BTCUSDT', side: 'SELL', quantity: qty, price, from: 'BTC', to: 'USDT', estNotionalUsdt: n, estFeeUsdt: n * feeRate, maxSlippageUsdt: Number(qty) * t.bid * slip,
      why: `${s.id} sell lot L${e.level} #${e.lotId}: ${(e.targetPct * 100).toFixed(0)} % net target reached (age ${e.ageHours.toFixed(0)} h, target price ${e.targetPrice.toFixed(2)})`,
      ladder: { level: e.level, lotId: e.lotId, targetPct: e.targetPct } });
  }
  for (const e of r.entries) {
    const what = `${s.id} buy lot L${e.level} (${e.budgetUsdt} USDT at or below ${e.levelPrice.toFixed(2)})`;
    if (buyBlocked) {
      skipped.push({ what, reason: buyBlocked });
      continue;
    }
    const price = roundToTick(t.ask * (1 + slip), btc.tickSize, 'up');
    const qty = floorToStep(e.budgetUsdt / Number(price), btc.stepSize);
    const n = Number(qty) * Number(price);
    add({ purpose: 'ladder_buy', symbol: 'BTCUSDT', side: 'BUY', quantity: qty, price, from: 'USDT', to: 'BTC', estNotionalUsdt: n, estFeeUsdt: n * feeRate, maxSlippageUsdt: Number(qty) * t.ask * slip, why: what,
      ladder: { level: e.level, lotId: null, targetPct: null } });
  }
  return { legs, skipped };
}

/** Bars for a ladder decision at hourly bar `bar`, and whether the decision's inputs are complete. */
export function ladderBarsReady(s: LadderDef, bars: Bar[], bar: number) {
  const recent = bars.slice(-s.contiguousBars);
  return recent.length === s.contiguousBars && recent[recent.length - 1].openTime === bar && recent[recent.length - 1].openTime - recent[0].openTime === (s.contiguousBars - 1) * HOUR_MS;
}
