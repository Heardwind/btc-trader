/**
 * Pre-registered perpetual strategies (docs/RESEARCH.md §13.2). Each returns a TARGET direction (+1, 0, −1) at a
 * decision time; the account layer turns a target change into orders. The long/flat variant is the identical rule
 * with every −1 replaced by 0. Ids are frozen: a parameter change needs a new id.
 */
import { Bar, HOUR_MS } from '../strategy/types';

export type Target = -1 | 0 | 1;
export type Sides = 'long_flat' | 'long_short';

export interface FutPosition {
  side: 1 | -1;
  entryTime: number; // fill time (ms)
}

export interface FutInput {
  perp: Bar[]; // perp closes, ascending, ending with the bar just closed (contiguous)
  premium: (number | null)[]; // premium-index closes aligned with `perp` (null if missing)
  position: FutPosition | null;
  now: number; // decision time (close of the last bar)
}

export interface FutDecision {
  decide: boolean; // false: not a decision hour for this strategy (no record, no orders)
  target: Target;
  reason: string;
  inputs: Record<string, number | string | null>;
}

export interface FutStrategy {
  id: string; // base id, without the sides suffix
  label: string;
  hypothesis: string;
  lookbackHours: number; // bars needed in `perp` / `premium`
  params: Record<string, number>;
  evaluate(i: FutInput): FutDecision;
}

const DAY_MS = 24 * HOUR_MS;
const fmt = (n: number, d = 0) => n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const pctS = (n: number, d = 2) => `${n >= 0 ? '+' : ''}${(n * 100).toFixed(d)}%`;

/** F1: sign of the N-day perp return, decided once a day at the close of the 23:00 UTC bar. */
export function makeTsMom(days: number): FutStrategy {
  const h = days * 24;
  return {
    id: `fut_tsmom${days}@1`,
    label: `F1 ${days}-day trend`,
    hypothesis: 'Multi-day trends persist (slow information diffusion, herding); a short leg should earn in down-trends.',
    lookbackHours: h + 1,
    params: { lookbackDays: days },
    evaluate({ perp, position }): FutDecision {
      const last = perp[perp.length - 1];
      if ((last.openTime + HOUR_MS) % DAY_MS !== 0) return { decide: false, target: (position?.side ?? 0) as Target, reason: '', inputs: {} as FutDecision['inputs'] };
      const then = perp[perp.length - 1 - h];
      const r = last.close / then.close - 1;
      const target: Target = r > 0 ? 1 : r < 0 ? -1 : ((position?.side ?? 0) as Target);
      return {
        decide: true,
        target,
        reason: `${days}-day return ${pctS(r)} (close ${fmt(last.close, 1)} vs ${fmt(then.close, 1)} ${days} days earlier) → ${target === 1 ? 'long' : target === -1 ? 'short' : 'flat'}`,
        inputs: { close: last.close, closeThen: then.close, ret: r },
      };
    },
  };
}

/** F2: extreme 24h-average premium (vs its trailing 90-day percentiles) plus a momentum turn → fade, hold 72h. */
export function makePremRev(pctHi = 0.95, holdHours = 72): FutStrategy {
  const W = 2160;
  const tag = pctHi === 0.95 ? '' : `_p${Math.round(pctHi * 1000)}`;
  return {
    id: `fut_premrev${tag}@1`,
    label: `F2 premium reversal${tag ? ` (${(pctHi * 100).toFixed(1)}/${((1 - pctHi) * 100).toFixed(1)} pct)` : ''}`,
    hypothesis: 'An extreme perp premium (crowded leveraged longs) that loses momentum unwinds; the mirror for an extreme discount.',
    lookbackHours: W + 24 + 1,
    params: { pctHi, pctLo: +(1 - pctHi).toFixed(4), windowHours: W, avgHours: 24, smaHours: 24, holdHours },
    evaluate({ perp, premium, position, now }): FutDecision {
      const n = perp.length;
      const last = perp[n - 1];
      if (position) {
        const held = (now - position.entryTime) / HOUR_MS;
        // Exit order fills at the next open: holdHours after the hour in which the entry filled (live fills land a
        // few hundred ms after hh:00:31; anchoring to the hour keeps backtest and paper holds identical).
        const exitDue = now >= Math.floor(position.entryTime / HOUR_MS) * HOUR_MS + holdHours * HOUR_MS;
        return {
          decide: true,
          target: exitDue ? 0 : position.side,
          reason: exitDue ? `${holdHours}h hold complete (held ${held.toFixed(1)}h) → close` : `holding ${position.side > 0 ? 'long' : 'short'} ${held.toFixed(1)}h of ${holdHours}h; signals ignored while open`,
          inputs: { heldHours: held } as FutDecision['inputs'],
        };
      }
      // P24 series: mean of 24 premium closes ending at each hour; need the current one and the previous W.
      const p24 = (end: number): number | null => {
        let s = 0;
        for (let k = end - 23; k <= end; k++) {
          const v = premium[k];
          if (v === null || v === undefined) return null;
          s += v;
        }
        return s / 24;
      };
      const cur = p24(n - 1);
      const hist: number[] = [];
      for (let e = n - 1 - W; e < n - 1; e++) {
        const v = p24(e);
        if (v !== null) hist.push(v);
      }
      if (cur === null || hist.length < W * 0.9) return { decide: true, target: 0, reason: 'premium history incomplete → flat', inputs: { p24: cur, histN: hist.length } as FutDecision['inputs'] };
      hist.sort((a, b) => a - b);
      const q = (p: number) => hist[Math.min(hist.length - 1, Math.max(0, Math.floor(p * (hist.length - 1))))];
      const hi = q(pctHi);
      const lo = q(1 - pctHi);
      let sma = 0;
      for (let k = n - 24; k < n; k++) sma += perp[k].close;
      sma /= 24;
      const inputs = { p24: cur, hi, lo, close: last.close, sma24: sma };
      const bp = (x: number) => `${(x * 1e4).toFixed(2)} bp`;
      if (cur > hi && last.close < sma) return { decide: true, target: -1, reason: `24h premium ${bp(cur)} > ${(pctHi * 100).toFixed(1)}th pct ${bp(hi)} and close ${fmt(last.close, 1)} < 24h SMA ${fmt(sma, 1)} → short`, inputs };
      if (cur < lo && last.close > sma) return { decide: true, target: 1, reason: `24h premium ${bp(cur)} < ${((1 - pctHi) * 100).toFixed(1)}th pct ${bp(lo)} and close ${fmt(last.close, 1)} > 24h SMA ${fmt(sma, 1)} → long`, inputs };
      const why = cur > hi ? `premium extreme high (${bp(cur)} > ${bp(hi)}) but momentum intact (close ≥ SMA)` : cur < lo ? `premium extreme low (${bp(cur)} < ${bp(lo)}) but no up-turn (close ≤ SMA)` : `24h premium ${bp(cur)} within [${bp(lo)}, ${bp(hi)}]`;
      return { decide: true, target: 0, reason: `${why} → flat`, inputs };
    },
  };
}

/** Long/flat variant: identical rule, shorts replaced by flat. */
export function applySides(d: FutDecision, sides: Sides): FutDecision {
  if (sides === 'long_short' || d.target !== -1) return d;
  return { ...d, target: 0, reason: `${d.reason.replace(/ → short$/, '')} → short signal; long/flat variant stays flat` };
}

export const F1 = makeTsMom(30);
export const F2 = makePremRev(0.95, 72);
export const FUT_PRIMARY = [F1, F2];
export const FUT_SENSITIVITY: Record<string, FutStrategy[]> = {
  [F1.id]: [makeTsMom(20), makeTsMom(60)],
  [F2.id]: [makePremRev(0.9, 72), makePremRev(0.975, 72)],
};
export const futStrategy = (id: string) => [...FUT_PRIMARY, ...Object.values(FUT_SENSITIVITY).flat()].find((s) => s.id === id);
