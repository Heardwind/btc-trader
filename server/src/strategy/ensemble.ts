import { dailyCloses, isDailyCloseBar } from './daily';
import { Condition, HOUR_MS, StrategyDef, StrategyInput, StrategyResult } from './types';

/**
 * H5 — Donchian trend ensemble with volatility targeting (docs/RESEARCH.md §16).
 * Source rules: Zarattini, Pagani & Barbon, "Catching Crypto Trends" (Concretum Research, 2025), §4.2–4.3, §5.1.
 * Spot adaptation (our choice, pre-registered): long-only, every sub-model capped at 100 % (source: 200 %),
 * daily closes = Binance BTCUSDT 00:00 UTC, fills at the next hourly open like every other strategy here.
 */

const DAY_MS = 24 * HOUR_MS;

export interface EnsembleParams {
  lookbacks: number[]; // Donchian channel lengths in daily closes (source: 5,10,20,30,60,90,150,250,360)
  targetVol: number; // annualized (source: 25 %)
  volDays: number; // daily returns in the vol estimate (source: "3-month"; ours: 90)
  capPerModel: number; // max weight of one sub-model (source 200 %; spot, no leverage: 100 %)
  rebalanceThreshold: number; // vol-driven rebalances only if |current − target| > threshold × target (source: 20 %)
  replayDays: number; // daily closes replayed to rebuild every sub-model's position and trailing stop (ours: 540)
}

export interface SubModel {
  n: number;
  pos: 0 | 1;
  stop: number | null; // trailing stop in force for the NEXT close
  changedToday: boolean;
  up: number;
  mid: number;
}

/**
 * Replays one n-day Donchian model over `closes` (oldest first), starting flat at the first full channel.
 * Source rule: enter when Close_t = max(last n closes); exit at the first Close_t <= TrailingStop_t; the stop starts at
 * the channel midpoint at entry and then ratchets: TrailingStop_{t+1} = max(TrailingStop_t, Mid_t). Never lowered.
 */
export function replayDonchian(closes: number[], n: number): SubModel {
  let pos: 0 | 1 = 0;
  let stop: number | null = null;
  let changed = false;
  let up = NaN;
  let mid = NaN;
  for (let t = n - 1; t < closes.length; t++) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let k = t - n + 1; k <= t; k++) {
      hi = Math.max(hi, closes[k]);
      lo = Math.min(lo, closes[k]);
    }
    up = hi;
    mid = 0.5 * (hi + lo);
    const c = closes[t];
    changed = false;
    if (pos === 1 && stop !== null && c <= stop) {
      pos = 0;
      stop = null;
      changed = true;
    } else if (pos === 1) {
      stop = Math.max(stop ?? mid, mid);
    } else if (c >= hi) {
      pos = 1;
      stop = mid;
      changed = true;
    }
  }
  return { n, pos, stop, changedToday: changed, up, mid };
}

/** Annualized vol of the last `days` simple daily returns (sample stdev × √365). Null if too few closes. */
export function dailyVol(closes: number[], days: number): number | null {
  if (closes.length < days + 1) return null;
  const xs = closes.slice(-(days + 1));
  const r: number[] = [];
  for (let i = 1; i < xs.length; i++) r.push(xs[i] / xs[i - 1] - 1);
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
  return sd * Math.sqrt(365);
}

export interface EnsembleState {
  models: SubModel[];
  vol: number | null;
  weightPerModel: number | null;
  target: number | null;
  signalEvent: boolean;
  closesUsed: number;
  missingDays: number;
}

/** Pure ensemble computation on daily closes (missing days are dropped, not filled). */
export function ensembleState(closesWithGaps: (number | null)[], p: EnsembleParams): EnsembleState {
  const closes = closesWithGaps.filter((c): c is number => c !== null);
  const missingDays = closesWithGaps.length - closes.length;
  const models = p.lookbacks.map((n) => replayDonchian(closes, n));
  const vol = dailyVol(closes, p.volDays);
  const longest = Math.max(...p.lookbacks);
  const ready = vol !== null && vol > 0 && closes.length >= longest;
  const weightPerModel = ready ? Math.min(p.targetVol / vol!, p.capPerModel) : null;
  const target = weightPerModel === null ? null : models.reduce((a, m) => a + weightPerModel * m.pos, 0) / models.length;
  return { models, vol, weightPerModel, target, signalEvent: models.some((m) => m.changedToday), closesUsed: closes.length, missingDays };
}

const pct = (n: number, d = 1) => `${(n * 100).toFixed(d)}%`;

export function makeDonchianEnsemble(id: string, name: string, version: number, description: string, p: EnsembleParams): StrategyDef {
  const lookback = p.replayDays * 24 + 24;

  function evaluate(input: StrategyInput): StrategyResult {
    const bar = input.bars[input.bars.length - 1];
    const provisional = !isDailyCloseBar(bar.openTime);
    const hrs = ((DAY_MS - ((bar.openTime + HOUR_MS) % DAY_MS)) % DAY_MS) / HOUR_MS;
    const { closes } = dailyCloses(input.bars, p.replayDays);
    const st = ensembleState(closes, p);
    const current = input.exposure ?? (input.position ? 1 : 0);
    const longs = st.models.filter((m) => m.pos === 1).length;
    const gap = st.target === null ? null : current - st.target;
    const drift = st.target === null ? null : st.target > 0 ? Math.abs(gap!) / st.target : current > 0.001 ? Infinity : 0;

    const conditions: Condition[] = [
      { key: 'daily_close', label: 'UTC daily close reached (00:00); hours left', met: !provisional, value: provisional ? hrs : 0, threshold: null, op: 'info', unit: 'h', role: 'filter' },
      ...st.models.map((m): Condition => ({
        key: `donchian_${m.n}`,
        label: m.pos ? `${m.n}d model long; close above trailing stop` : `${m.n}d model flat; close at ${m.n}-day high close`,
        met: m.pos === 1,
        value: input.bars[input.bars.length - 1].close,
        threshold: m.pos ? m.stop : m.up,
        op: m.pos ? '>' : '>=',
        unit: 'USDT',
        role: 'entry',
      })),
      { key: 'vol', label: `${p.volDays}-day realized vol (annualized)`, met: st.vol === null ? null : true, value: st.vol, threshold: p.targetVol, op: 'info', unit: 'ratio', role: 'filter' },
      { key: 'target', label: `Target BTC share = (${longs}/${st.models.length} models long) × min(${pct(p.capPerModel, 0)}, ${pct(p.targetVol, 0)} / vol)`, met: st.target === null ? null : true, value: st.target, threshold: null, op: 'info', unit: 'ratio', role: 'entry' },
      { key: 'current', label: 'Current BTC share of equity', met: true, value: current, threshold: null, op: 'info', unit: 'ratio', role: 'entry' },
      { key: 'drift', label: `Vol-driven drift |current − target| / target > ${pct(p.rebalanceThreshold, 0)} (or a model entered/exited today)`, met: drift === null ? null : st.signalEvent || drift > p.rebalanceThreshold, value: drift === Infinity ? null : drift, threshold: p.rebalanceThreshold, op: '>', unit: 'ratio', role: 'filter' },
    ];
    const inPos = current > 0.001;
    const desc = st.target === null
      ? `ensemble unavailable (${st.closesUsed} daily closes, vol ${st.vol === null ? 'n/a' : pct(st.vol)})`
      : `${longs}/${st.models.length} Donchian models long, vol ${pct(st.vol!)} → target ${pct(st.target)} vs current ${pct(current)}`;

    if (st.target === null) {
      return { signal: 'NONE', action: provisional ? (inPos ? 'HOLD' : 'STAY_CASH') : 'SKIP', reason: `${provisional ? 'Waiting' : 'Skipped'}: ${desc}.`, conditions };
    }
    if (provisional) {
      return { signal: 'NONE', action: inPos ? 'HOLD' : 'STAY_CASH', reason: `Decides only at the 00:00 UTC daily close (${hrs}h). Now ${desc}.`, conditions };
    }
    const trade = st.signalEvent ? Math.abs(gap!) > 1e-9 : drift! > p.rebalanceThreshold;
    if (!trade) {
      return { signal: 'NONE', action: inPos ? 'HOLD' : 'STAY_CASH', reason: `No rebalance: ${desc}${st.signalEvent ? '' : `; drift ${pct(drift!)} within ${pct(p.rebalanceThreshold, 0)}`}.`, conditions };
    }
    const why = st.signalEvent ? `signal change (${st.models.filter((m) => m.changedToday).map((m) => `${m.n}d ${m.pos ? 'entry' : 'exit'}`).join(', ')})` : `vol drift ${pct(drift!)}`;
    return { signal: 'REBALANCE', action: st.target > current ? 'BUY' : 'SELL', reason: `Rebalance on ${why}: ${desc}.`, conditions, targetExposure: st.target };
  }

  return { id, name, version, description, params: { ...p, lookbacks: p.lookbacks.join(',') }, lookback, contiguousBars: 2, cadence: 'daily', evaluate };
}
