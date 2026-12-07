import { Bar, Condition, HOUR_MS, StrategyAction } from './types';

/**
 * H4 dip-buying lot ladder (docs/RESEARCH.md §11, pre-registered). Pure functions shared by the backtest
 * and the paper engine: given closed bars, the open lots and the persisted ladder state, decide which lots
 * to sell and which levels to buy at this hourly close. Highs/lows are never used, so nothing is assumed
 * about the order of events inside a candle.
 */

export interface LadderParams {
  lotUsdt: number; // gross quote per lot
  spacing: number; // level i (1-based) = R x (1 - spacing x i)
  levels: number;
  refHours: number; // R = highest close of the last refHours hours while flat
  target: number; // initial net profit target (fraction of lot cost)
  aging: { afterHours: number; target: number }[]; // ascending; empty = fixed target (H4-A)
}

export interface LadderLot {
  id: string;
  level: number; // 1-based
  qtyNet: number; // BTC held for this lot (after the BTC buy fee)
  cost: number; // USDT spent (gross quote)
  entryTime: number; // fill time, ms
  entryPrice: number;
}

/** Persisted between decisions. `armed[i]` refers to level i+1. */
export interface LadderState {
  reference: number | null;
  referenceAt: number | null; // close time of the bar that set R
  armed: boolean[];
}

export interface LadderCosts {
  feeBps: number;
  slipBps: number; // expected adverse slippage on the exit fill
}

export interface LadderInput {
  bars: Bar[]; // closed 1h bars, ascending; last = decision bar
  lots: LadderLot[]; // open lots
  state: LadderState | null;
  usdt: number;
  btc: number;
  maxExposure: number;
  costs: LadderCosts;
}

export interface LadderExit {
  lotId: string;
  level: number;
  ageHours: number;
  targetPct: number;
  targetPrice: number;
  expectedNetPct: number;
}

export interface LadderEntry {
  level: number;
  levelPrice: number;
  budgetUsdt: number;
}

export interface LadderLevelView {
  level: number;
  price: number;
  armed: boolean;
  openLotId: string | null;
  triggered: boolean;
}

export interface LadderResult {
  action: StrategyAction;
  reason: string;
  conditions: Condition[];
  exits: LadderExit[];
  entries: LadderEntry[];
  /** Ladder state in force for this decision (R updated if flat), before any fill. */
  state: LadderState;
  levels: LadderLevelView[];
  /** Highest eligible (armed, free) level below the close, or null. */
  nextBuy: { level: number; price: number } | null;
}

export interface LadderDef {
  kind: 'ladder';
  id: string;
  name: string;
  version: number;
  description: string;
  params: Record<string, number | boolean | string>;
  ladder: LadderParams;
  lookback: number;
  contiguousBars: number;
  evaluate(input: LadderInput): LadderResult;
  settle(decisionState: LadderState, bars: Bar[], lotsAfter: LadderLot[]): LadderState;
}

const fmt = (n: number, d = 0) => n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (n: number, d = 1) => `${(n * 100).toFixed(d)}%`;

/** Net target for a lot of this age (hours since its fill). */
export function lotTarget(p: LadderParams, ageHours: number): number {
  let t = p.target;
  for (const a of p.aging) if (ageHours >= a.afterHours) t = a.target;
  return t;
}

/** Close at which selling the lot nets `targetPct` after exit slippage and both fees. */
export function lotTargetPrice(lot: LadderLot, targetPct: number, c: LadderCosts): number {
  return (lot.cost * (1 + targetPct)) / (lot.qtyNet * (1 - c.feeBps / 1e4) * (1 - c.slipBps / 1e4));
}

/** Expected net P&L fraction if the lot were sold at `price` (before the fill's own randomness). */
export function lotExpectedNet(lot: LadderLot, price: number, c: LadderCosts): number {
  return (lot.qtyNet * price * (1 - c.slipBps / 1e4) * (1 - c.feeBps / 1e4) - lot.cost) / lot.cost;
}

/** Highest close of the bars whose close time lies within the last `hours` hours (decision bar included). */
export function trailingHigh(bars: Bar[], hours: number): number {
  const end = bars[bars.length - 1].openTime;
  let hi = -Infinity;
  for (let i = bars.length - 1; i >= 0 && end - bars[i].openTime < hours * HOUR_MS; i--) hi = Math.max(hi, bars[i].close);
  return hi;
}

export const levelPrice = (p: LadderParams, reference: number, level: number) => reference * (1 - p.spacing * level);

export function makeLadder(id: string, name: string, version: number, description: string, p: LadderParams): LadderDef {
  const n = p.levels;

  /** State in force at this close: R trails while flat (all levels armed), frozen while lots are open. */
  function current(input: LadderInput): LadderState {
    const bar = input.bars[input.bars.length - 1];
    if (input.lots.length === 0 || !input.state || input.state.reference === null) {
      return { reference: trailingHigh(input.bars, p.refHours), referenceAt: bar.openTime + HOUR_MS, armed: Array(n).fill(true) };
    }
    return { reference: input.state.reference, referenceAt: input.state.referenceAt, armed: [...input.state.armed] };
  }

  function evaluate(input: LadderInput): LadderResult {
    const bar = input.bars[input.bars.length - 1];
    const close = bar.close;
    const t = bar.openTime + HOUR_MS; // decision (close) time
    const st = current(input);
    const R = st.reference!;
    const conditions: Condition[] = [
      { key: 'reference', label: input.lots.length ? 'Reference R (frozen while lots are open)' : `Reference R = ${p.refHours}h high close (trailing while flat)`, met: true, value: R, threshold: null, op: 'info', unit: 'USDT', role: 'filter' },
    ];

    // ---- exits first, each lot on its own
    const exits: LadderExit[] = [];
    for (const lot of [...input.lots].sort((a, b) => a.level - b.level)) {
      const age = (t - lot.entryTime) / HOUR_MS;
      const tgt = lotTarget(p, age);
      const tp = lotTargetPrice(lot, tgt, input.costs);
      const net = lotExpectedNet(lot, close, input.costs);
      const hit = net >= tgt;
      conditions.push({ key: `exit_l${lot.level}`, label: `Lot L${lot.level} (age ${age.toFixed(0)}h): close ≥ ${pct(tgt, 0)} net target`, met: hit, value: close, threshold: tp, op: '>=', unit: 'USDT', role: 'exit' });
      if (hit) exits.push({ lotId: lot.id, level: lot.level, ageHours: age, targetPct: tgt, targetPrice: tp, expectedNetPct: net });
    }

    // ---- entries: armed, free levels at or above the close
    const entries: LadderEntry[] = [];
    const skipped: string[] = [];
    const equity = input.usdt + input.btc * close;
    let usdt = input.usdt;
    let btcValue = input.btc * close;
    const levels: LadderLevelView[] = [];
    for (let lv = 1; lv <= n; lv++) {
      const price = levelPrice(p, R, lv);
      const open = input.lots.find((l) => l.level === lv) ?? null;
      const armed = st.armed[lv - 1] && !open;
      const triggered = armed && close <= price;
      levels.push({ level: lv, price, armed, openLotId: open?.id ?? null, triggered });
      conditions.push({
        key: `entry_l${lv}`,
        label: `L${lv} buy at −${pct(p.spacing * lv, 0)}${open ? ' (lot open)' : armed ? '' : ' (disarmed until a close above)'}`,
        met: triggered,
        value: close,
        threshold: price,
        op: '<=',
        unit: 'USDT',
        role: 'entry',
      });
      if (!triggered) continue;
      if (usdt < p.lotUsdt) skipped.push(`L${lv}: only ${fmt(usdt, 2)} USDT free`);
      else if (equity > 0 && (btcValue + p.lotUsdt) / equity > input.maxExposure + 1e-9) skipped.push(`L${lv}: exposure cap ${pct(input.maxExposure, 0)}`);
      else {
        entries.push({ level: lv, levelPrice: price, budgetUsdt: p.lotUsdt });
        usdt -= p.lotUsdt;
        btcValue += p.lotUsdt;
      }
    }
    const eligible = levels.filter((l) => l.armed && l.price < close).sort((a, b) => b.price - a.price)[0];
    const nextBuy = eligible ? { level: eligible.level, price: eligible.price } : null;

    // ---- explanation
    const parts: string[] = [];
    for (const e of exits) parts.push(`sell L${e.level} (age ${e.ageHours.toFixed(0)}h, target ${pct(e.targetPct, 0)} net reached: close ${fmt(close)} ≥ ${fmt(e.targetPrice)}, expected ${pct(e.expectedNetPct, 2)})`);
    for (const e of entries) parts.push(`buy L${e.level} (close ${fmt(close)} ≤ ${fmt(e.levelPrice)} = R ${fmt(R)} −${pct(p.spacing * e.level, 0)})`);
    let action: StrategyAction;
    let reason: string;
    if (entries.length) {
      action = 'BUY';
      reason = `Ladder: ${parts.join('; ')}.`;
    } else if (exits.length) {
      action = 'SELL';
      reason = `Ladder: ${parts.join('; ')}${input.lots.length > exits.length ? `; ${input.lots.length - exits.length} other lot(s) stay open` : ''}.`;
    } else if (skipped.length) {
      action = 'SKIP';
      reason = `Skipped ladder buy: ${skipped.join('; ')}.`;
    } else if (input.lots.length) {
      action = 'HOLD';
      const next = nextBuy ? `next buy L${nextBuy.level} at ${fmt(nextBuy.price)}` : 'no armed level below';
      reason = `Holding ${input.lots.length} lot(s); no lot at its target (close ${fmt(close)}); ${next}.`;
    } else {
      action = 'STAY_CASH';
      reason = nextBuy
        ? `In cash: close ${fmt(close)} is ${pct(close / nextBuy.price - 1, 2)} above L${nextBuy.level} ${fmt(nextBuy.price)} (R ${fmt(R)}).`
        : `In cash: no armed level below the close (R ${fmt(R)}).`;
    }
    if (skipped.length && (entries.length || exits.length)) reason += ` Skipped: ${skipped.join('; ')}.`;
    return { action, reason, conditions, exits, entries, state: st, levels, nextBuy };
  }

  /** State after this decision's fills: reset when flat, otherwise disarm bought levels and re-arm on a close above. */
  function settle(decisionState: LadderState, bars: Bar[], lotsAfter: LadderLot[]): LadderState {
    const bar = bars[bars.length - 1];
    if (lotsAfter.length === 0) {
      return { reference: trailingHigh(bars, p.refHours), referenceAt: bar.openTime + HOUR_MS, armed: Array(n).fill(true) };
    }
    const R = decisionState.reference!;
    const armed = decisionState.armed.map((a, i) => {
      const lv = i + 1;
      if (lotsAfter.some((l) => l.level === lv)) return false;
      return a || bar.close > levelPrice(p, R, lv);
    });
    return { reference: R, referenceAt: decisionState.referenceAt, armed };
  }

  const params: Record<string, number | string> = {
    lotUsdt: p.lotUsdt,
    spacing: p.spacing,
    levels: p.levels,
    refHours: p.refHours,
    target: p.target,
    aging: p.aging.map((a) => `${a.afterHours}h:${a.target}`).join(',') || 'none',
  };
  return { kind: 'ladder', id, name, version, description, params, ladder: p, lookback: p.refHours, contiguousBars: 2, evaluate, settle };
}
