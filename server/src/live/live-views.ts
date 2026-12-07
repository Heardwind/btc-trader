import { Pool, PoolClient } from 'pg';
import { loadCandles } from '../db/candles';
import { getLadder, getStrategy, isLadder } from '../strategy/registry';
import { lotTarget, lotTargetPrice } from '../strategy/ladder';
import { Bar, HOUR_MS } from '../strategy/types';
import { config } from '../config';
import { latestDailyCloseBar, liveLookbackHours, liveStrategyCatalog, standingTarget } from './allocation';
import { DEFAULT_LIMITS, LiveAccountRow } from './live-engine';
import { ladderRow, openLots, rowState } from './live-ladder';

/**
 * Read-only views for the Live tab, shaped like the Spot tab's (state, equity vs buy & hold, decision feed, fills).
 * They read only the database: stored candles, the reconciled ledger, cycles, orders and fills. No exchange call, no
 * write, no credential. The strategy explanation comes from the strategy's own evaluate() on stored closed bars.
 */

const H = HOUR_MS;
const windowTo = (bars: Bar[], end: number, n: number) => {
  const i = bars.findIndex((b) => b.openTime === end);
  return i < 0 ? null : bars.slice(Math.max(0, i - n + 1), i + 1);
};

export async function liveStateView(pool: Pool, a: LiveAccountRow, now = Date.now()) {
  const meta = liveStrategyCatalog().find((s) => s.id === a.strategy_id) ?? null;
  const hb = Math.floor(now / H) * H - H; // latest closed hourly bar
  const dc = latestDailyCloseBar(now);
  const bars = await loadCandles(pool, 'binance', 'BTCUSDT', hb - (liveLookbackHours(a.strategy_id) + 30) * H, hb + H);
  const last = bars[bars.length - 1] ?? null;
  const mark = last?.close ?? null;
  const led = new Map<string, number>((await pool.query(`SELECT asset, qty FROM live_ledger WHERE account_id=$1`, [a.id])).rows.map((r) => [r.asset, r.qty]));
  const btc = led.get('BTC') ?? 0;
  const usdt = led.get('USDT') ?? 0;
  const equity = mark === null ? null : usdt + btc * mark;
  const share = equity ? (btc * mark!) / equity : 0;
  const lim = { ...DEFAULT_LIMITS, ...(a.limits ?? {}) };
  const base = { strategy: meta, markPrice: mark, markAt: last ? last.openTime + H : null, nextHourlyClose: hb + 2 * H, nextDailyClose: dc + 24 * H + H, holdings: { btc, usdt, equity, share } };

  if (isLadder(a.strategy_id)) {
    const s = getLadder(a.strategy_id);
    const lots = await openLots(pool as unknown as PoolClient, a.id);
    const row = await ladderRow(pool as unknown as PoolClient, a.id);
    const w = windowTo(bars, hb, s.lookback);
    if (!w) return { ...base, kind: 'ladder' as const, provisional: null, ladder: null, reason: `BTCUSDT 1h candle closing ${new Date(hb + H).toISOString().slice(0, 16)} UTC not stored yet` };
    const costs = { feeBps: config.feeBps, slipBps: config.extraSlippageBps };
    const r = s.evaluate({ bars: w, lots, state: rowState(row && row.strategy_id === a.strategy_id ? row : null), usdt, btc, maxExposure: lim.maxExposure, costs });
    const t = hb + H;
    return {
      ...base,
      kind: 'ladder' as const,
      provisional: { action: r.action, reason: r.reason, conditions: r.conditions, asOf: t },
      ladder: {
        reference: r.state.reference, referenceFrozen: lots.length > 0, lotUsdt: s.ladder.lotUsdt,
        levels: r.levels.map((v) => ({ level: v.level, price: v.price, armed: v.armed, openLotId: v.openLotId })),
        nextBuy: r.nextBuy && { ...r.nextBuy, distancePct: mark ? r.nextBuy.price / mark - 1 : null },
        lots: lots.map((l) => {
          const age = (t - l.entryTime) / H;
          const tgt = lotTarget(s.ladder, age);
          const next = s.ladder.aging.find((x) => x.afterHours > age);
          const value = mark === null ? null : l.qtyNet * mark;
          return {
            id: l.id, level: l.level, entryTime: l.entryTime, entryPrice: l.entryPrice, qty: l.qtyNet, cost: l.cost, ageHours: age, marketValue: value,
            unrealizedPnl: value === null ? null : value - l.cost, unrealizedPnlPct: value === null ? null : value / l.cost - 1,
            targetPct: tgt, targetPrice: lotTargetPrice(l, tgt, costs), nextTargetChange: next ? { inHours: next.afterHours - age, targetPct: next.target } : null,
          };
        }),
      },
    };
  }

  const s = getStrategy(a.strategy_id);
  const position = share > 0.001 ? { qty: btc, entryPrice: mark ?? 0, entryTime: 0, stopPrice: null } : null;
  const ev = (end: number) => {
    const w = windowTo(bars, end, s.lookback);
    return w ? s.evaluate({ bars: w, coinbase: new Map(), premium: new Map(), position, exposure: share }) : null;
  };
  const atClose = ev(dc);
  const atHour = hb === dc ? null : ev(hb);
  const target = standingTarget(a.strategy_id, bars, dc);
  return {
    ...base,
    kind: 'position' as const,
    target,
    lastDecision: atClose && { barOpen: dc, action: atClose.action, reason: atClose.reason, conditions: atClose.conditions },
    provisional: atHour && { action: atHour.action, reason: atHour.reason, conditions: atHour.conditions, asOf: hb + H },
  };
}

/** Equity, net contributions, and BTC buy & hold of the same contributions (each bought at its hourly close). */
export async function liveEquityView(pool: Pool, accountId: number, range: string) {
  const since = range === '1d' ? Date.now() - 24 * H : range === '7d' ? Date.now() - 7 * 24 * H : 0;
  const pts = (await pool.query(`SELECT ts, equity_usdt, net_contributions FROM live_equity WHERE account_id=$1 AND ts >= $2 ORDER BY ts`, [accountId, new Date(since)])).rows;
  const flows = (await pool.query(`SELECT detected_at, value_usdt FROM live_cash_flows WHERE account_id=$1 AND value_usdt IS NOT NULL ORDER BY detected_at`, [accountId])).rows;
  if (!pts.length) return { points: [] };
  const from = Math.min(new Date(pts[0].ts).getTime(), flows.length ? new Date(flows[0].detected_at).getTime() : Infinity) - 2 * H;
  const bars = await loadCandles(pool, 'binance', 'BTCUSDT', from, Date.now() + H);
  const priceAt = (t: number) => {
    let lo = 0;
    let hi = bars.length - 1;
    let best: number | null = null;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (bars[m].openTime + H <= t) {
        best = bars[m].close;
        lo = m + 1;
      } else hi = m - 1;
    }
    return best ?? bars[0]?.close ?? null;
  };
  // thin to at most ~600 points
  const step = Math.max(1, Math.ceil(pts.length / 600));
  const out = [];
  for (let i = 0; i < pts.length; i += step) {
    const p = pts[i];
    const t = new Date(p.ts).getTime();
    const px = priceAt(t);
    let bh: number | null = px === null ? null : 0;
    for (const f of flows) {
      const ft = new Date(f.detected_at).getTime();
      if (ft > t || bh === null) continue;
      const fp = priceAt(ft);
      bh = fp ? bh + (f.value_usdt / fp) * px! : null;
    }
    const anyFlow = flows.some((f) => new Date(f.detected_at).getTime() <= t);
    out.push({ ts: t, equity: p.equity_usdt, contributions: p.net_contributions, benchmark: anyFlow ? bh : null });
  }
  return { points: out };
}

/**
 * Decision history: scheduler cycles (consecutive identical idle cycles collapsed into one line with a count),
 * orders, external cash flows and this account's system events, newest first.
 */
export async function liveFeedView(pool: Pool, accountId: number, name: string) {
  const cycles = (await pool.query(
    `SELECT id, started_at, status, waiting_for, notes, plan, target_share, actual_share FROM live_cycles WHERE account_id=$1 AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1500`, [accountId])).rows.reverse();
  const orders = (await pool.query(
    `SELECT o.id, o.cycle_id, o.client_order_id, o.purpose, o.side, o.price, o.quantity, o.status, o.executed_qty, o.cumm_quote_qty, o.reason, o.last_error, o.created_at,
            COALESCE(sum(f.commission_usdt),0) fee_usdt, count(f.id)::int fills
       FROM live_orders o LEFT JOIN live_fills f ON f.order_id=o.id WHERE o.account_id=$1 GROUP BY o.id ORDER BY o.id DESC LIMIT 200`, [accountId])).rows;
  const ordersByCycle = new Map<string, typeof orders>();
  for (const o of orders) if (o.cycle_id) ordersByCycle.set(String(o.cycle_id), [...(ordersByCycle.get(String(o.cycle_id)) ?? []), o]);
  const groups: { kind: 'cycle'; t: number; until: number; count: number; status: string; waitingFor: string | null; notes: string[]; planned: string[]; targetShare: number | null; actualShare: number | null; orders: typeof orders }[] = [];
  for (const c of cycles) {
    const os = ordersByCycle.get(String(c.id)) ?? [];
    const notes: string[] = (c.notes ?? []).filter((n: string) => !/^missed interval/.test(n));
    const planned = (c.plan?.legs ?? []).map((l: { purpose: string; side: string; quantity: string; price: string }) => `${l.purpose} ${l.side} ${l.quantity} BTCUSDT @ ${l.price}`);
    const prev = groups[groups.length - 1];
    const t = new Date(c.started_at).getTime();
    const quiet = !os.length && !notes.length;
    if (prev && quiet && !prev.orders.length && !prev.notes.length && prev.status === c.status && prev.waitingFor === c.waiting_for && prev.planned.join() === planned.join()) {
      prev.count++;
      prev.until = t;
      prev.actualShare = c.actual_share;
      continue;
    }
    groups.push({ kind: 'cycle', t, until: t, count: 1, status: c.status, waitingFor: c.waiting_for, notes, planned, targetShare: c.target_share, actualShare: c.actual_share, orders: os });
  }
  const flows = (await pool.query(`SELECT id, asset, amount, value_usdt, detected_at, source, note FROM live_cash_flows WHERE account_id=$1 ORDER BY id DESC LIMIT 100`, [accountId])).rows
    .map((f) => ({ kind: 'flow' as const, t: new Date(f.detected_at).getTime(), ...f }));
  const events = (await pool.query(`SELECT id, ts, level, kind, message FROM system_events WHERE data->>'accountId' = $1::text OR (kind LIKE 'live_%' AND data IS NULL AND message LIKE '%' || $2 || '%') ORDER BY id DESC LIMIT 100`, [accountId, name])).rows
    .map((e) => ({ kind: 'event' as const, t: new Date(e.ts).getTime(), ...e }));
  const items = [...groups.slice(-150), ...flows, ...events].sort((x, y) => y.t - x.t).slice(0, 250);
  return { items };
}

/** Real fills of this account, as chart markers with their order context. */
export async function liveFillsView(pool: Pool, accountId: number) {
  return (await pool.query(
    `SELECT f.id::text id, f.side, f.price, f.traded_at filled_at, f.qty, f.quote_qty, f.commission, f.commission_asset, f.commission_usdt,
            o.client_order_id, o.purpose, o.reason, o.ladder_level
       FROM live_fills f JOIN live_orders o ON o.id=f.order_id WHERE f.account_id=$1 AND f.symbol='BTCUSDT' ORDER BY f.id DESC LIMIT 500`, [accountId])).rows;
}
