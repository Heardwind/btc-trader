import { Bar, Condition, HOUR_MS, StrategyDef, StrategyInput, StrategyResult } from './types';

/**
 * Daily-cadence strategies (H2, H3 in docs/RESEARCH.md §9). Rules are pre-registered; changing a
 * parameter requires a new id/version. Both act only at the UTC daily close = close of the 23:00 UTC
 * hourly bar, so they trade at most once per day.
 */

export const DAY_MS = 24 * HOUR_MS;

const fmt = (n: number, d = 0) => n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (n: number, d = 1) => `${(n * 100).toFixed(d)}%`;

/** True when this hourly bar closes at 00:00 UTC, i.e. it completes a UTC day. */
export const isDailyCloseBar = (openTime: number) => (openTime + HOUR_MS) % DAY_MS === 0;

/** Hours until the next 00:00 UTC close, counted from the close of the given bar. */
const hoursToDailyClose = (openTime: number) => ((DAY_MS - ((openTime + HOUR_MS) % DAY_MS)) % DAY_MS) / HOUR_MS;

/** Find the bar with this open time in an ascending array, searching backwards from a hint index. */
function findBar(bars: Bar[], openTime: number, hint: number): Bar | null {
  let i = Math.min(Math.max(hint, 0), bars.length - 1);
  while (i >= 0 && bars[i].openTime > openTime) i--;
  if (i < 0) return null; // earlier than the first bar: the day is missing (D2, docs/RESEARCH.md §21)
  while (i < bars.length - 1 && bars[i].openTime < openTime) i++;
  return bars[i]?.openTime === openTime ? bars[i] : null;
}

/**
 * Last `n` daily closes ending at the most recent completed UTC day, oldest first. When the last bar is
 * not itself a daily-close bar, its close stands in for "today" (provisional: what would happen if the
 * day closed now). Missing days are null.
 */
export function dailyCloses(bars: Bar[], n: number): { closes: (number | null)[]; provisional: boolean } {
  const last = bars[bars.length - 1];
  const provisional = !isDailyCloseBar(last.openTime);
  const out: (number | null)[] = [last.close];
  // Open time of the previous completed day's 23:00 UTC bar.
  let t = provisional ? Math.floor((last.openTime + HOUR_MS) / DAY_MS) * DAY_MS - HOUR_MS : last.openTime - DAY_MS;
  let hint = bars.length - 1 - (last.openTime - t) / HOUR_MS;
  while (out.length < n) {
    const b = findBar(bars, t, hint);
    out.push(b ? b.close : null);
    t -= DAY_MS;
    hint -= 24;
  }
  return { closes: out.reverse(), provisional };
}

// ---------------------------------------------------------------------------------------- H2

export interface SmaTrendParams {
  smaDays: number;
}

export function makeSmaTrend(id: string, name: string, version: number, description: string, p: SmaTrendParams): StrategyDef {
  // +24 bars of slack so an isolated missing hour inside the window cannot push the oldest day out.
  const lookback = p.smaDays * 24 + 24;

  function evaluate(input: StrategyInput): StrategyResult {
    const { bars, position } = input;
    const bar = bars[bars.length - 1];
    const { closes, provisional } = dailyCloses(bars, p.smaDays);
    const present = closes.filter((c): c is number => c !== null);
    const complete = present.length === p.smaDays;
    const sma = complete ? present.reduce((a, b) => a + b, 0) / p.smaDays : null;
    const close = bar.close;
    const above = sma === null ? null : close > sma;
    const hrs = hoursToDailyClose(bar.openTime);
    const inPos = !!position && position.qty > 0;

    const conditions: Condition[] = [
      { key: 'daily_close', label: 'UTC daily close reached (00:00); hours left', met: !provisional, value: provisional ? hrs : 0, threshold: null, op: 'info', unit: 'h', role: 'filter' },
      {
        key: 'sma',
        label: `${provisional ? 'Price' : 'Daily close'} ${inPos ? 'below' : 'above'} ${p.smaDays}-day SMA`,
        met: above === null ? null : inPos ? !above : above,
        value: close,
        threshold: sma,
        op: inPos ? '<' : '>',
        unit: 'USDT',
        role: inPos ? 'exit' : 'entry',
      },
      { key: 'sma_history', label: `Daily closes available (of ${p.smaDays})`, met: complete, value: present.length, threshold: p.smaDays, op: '>=', unit: 'days', role: 'filter' },
    ];
    const vs = sma === null ? '' : `${fmt(close)} vs ${p.smaDays}d SMA ${fmt(sma)} (${close >= sma ? '+' : ''}${pct(close / sma - 1, 2)})`;

    if (provisional) {
      const reason = inPos
        ? `Holding; exits only at the 00:00 UTC daily close (${hrs}h). Now ${vs || 'SMA unavailable'}${above === false ? ' — would exit if the day closed here' : ''}.`
        : `In cash; enters only at the 00:00 UTC daily close (${hrs}h). Now ${vs || 'SMA unavailable'}${above ? ' — would enter if the day closed here' : ''}.`;
      return { signal: 'NONE', action: inPos ? 'HOLD' : 'STAY_CASH', reason, conditions };
    }
    if (inPos) {
      if (above === false) return { signal: 'EXIT', action: 'SELL', reason: `Trend exit: daily close ${vs}.`, conditions };
      return { signal: 'NONE', action: 'HOLD', reason: above === null ? `Holding: ${p.smaDays}-day SMA unavailable (${present.length}/${p.smaDays} daily closes); no exit without it.` : `Holding: daily close ${vs}.`, conditions };
    }
    if (above === null) return { signal: 'NONE', action: 'SKIP', reason: `Skipped: only ${present.length}/${p.smaDays} daily closes available, ${p.smaDays}-day SMA undefined.`, conditions };
    if (above) return { signal: 'ENTER', action: 'BUY', reason: `Trend entry: daily close ${vs}.`, conditions };
    return { signal: 'NONE', action: 'STAY_CASH', reason: `No trend: daily close ${vs}.`, conditions };
  }

  return { id, name, version, description, params: { ...p }, lookback, contiguousBars: 2, cadence: 'daily', evaluate };
}

// ---------------------------------------------------------------------------------------- H3

export interface VolTargetParams {
  targetVol: number; // annualized, e.g. 0.5
  volDays: number;
  band: number; // minimum |target - current| exposure change to trade
  maxExposure: number; // strategy-level cap; the engine's risk limit also applies
}

export function realizedVol(bars: Bar[], hours: number): { vol: number | null; n: number } {
  const rets: number[] = [];
  const end = bars[bars.length - 1].openTime;
  for (let i = bars.length - 1; i > 0 && rets.length < hours; i--) {
    const a = bars[i - 1];
    const b = bars[i];
    if (end - b.openTime >= hours * HOUR_MS) break;
    if (b.openTime - a.openTime === HOUR_MS) rets.push(Math.log(b.close / a.close));
  }
  if (rets.length < 2) return { vol: null, n: rets.length };
  const mean = rets.reduce((x, y) => x + y, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((x, r) => x + (r - mean) ** 2, 0) / (rets.length - 1));
  return { vol: sd * Math.sqrt(24 * 365), n: rets.length };
}

export function makeVolTarget(id: string, name: string, version: number, description: string, p: VolTargetParams): StrategyDef {
  const hours = p.volDays * 24;
  const minReturns = hours - 20; // 700 of 720 for 30 days
  const lookback = hours + 24;

  function evaluate(input: StrategyInput): StrategyResult {
    const bar = input.bars[input.bars.length - 1];
    const provisional = !isDailyCloseBar(bar.openTime);
    const { vol, n } = realizedVol(input.bars, hours);
    const ok = vol !== null && n >= minReturns;
    const target = ok ? Math.min(p.maxExposure, p.targetVol / vol!) : null;
    const current = input.exposure ?? (input.position ? 1 : 0);
    const gap = target === null ? null : target - current;
    const hrs = hoursToDailyClose(bar.openTime);

    const conditions: Condition[] = [
      { key: 'daily_close', label: 'UTC daily close reached (00:00); hours left', met: !provisional, value: provisional ? hrs : 0, threshold: null, op: 'info', unit: 'h', role: 'filter' },
      { key: 'realized_vol', label: `Realized vol (${p.volDays}d hourly, annualized) vs target`, met: ok ? true : null, value: vol, threshold: p.targetVol, op: 'info', unit: 'ratio', role: 'filter' },
      { key: 'target_exposure', label: `Target BTC share = min(${pct(p.maxExposure, 0)}, ${pct(p.targetVol, 0)} / vol)`, met: ok ? true : null, value: target, threshold: null, op: 'info', unit: 'ratio', role: 'entry' },
      { key: 'current_exposure', label: 'Current BTC share of equity', met: true, value: current, threshold: null, op: 'info', unit: 'ratio', role: 'entry' },
      { key: 'band', label: `|target − current| ≥ ${pct(p.band, 0)} band`, met: gap === null ? null : Math.abs(gap) >= p.band, value: gap === null ? null : Math.abs(gap), threshold: p.band, op: '>=', unit: 'ratio', role: 'entry' },
    ];
    const inPos = current > 0.001;
    const desc = ok ? `vol ${pct(vol!)} → target ${pct(target!)} vs current ${pct(current)}` : `realized vol unavailable (${n}/${hours} hourly returns)`;

    if (!ok) return { signal: 'NONE', action: provisional ? (inPos ? 'HOLD' : 'STAY_CASH') : 'SKIP', reason: `${provisional ? 'Waiting' : 'Skipped rebalance'}: ${desc}.`, conditions };
    if (provisional) {
      return { signal: 'NONE', action: inPos ? 'HOLD' : 'STAY_CASH', reason: `Rebalances only at the 00:00 UTC daily close (${hrs}h). Now ${desc}${Math.abs(gap!) >= p.band ? ' — would rebalance if the day closed here' : ''}.`, conditions };
    }
    if (Math.abs(gap!) < p.band) {
      return { signal: 'NONE', action: inPos ? 'HOLD' : 'STAY_CASH', reason: `No rebalance: ${desc}; difference ${pct(Math.abs(gap!))} is inside the ${pct(p.band, 0)} band.`, conditions };
    }
    return {
      signal: 'REBALANCE',
      action: gap! > 0 ? 'BUY' : 'SELL',
      reason: `Rebalance ${gap! > 0 ? 'up' : 'down'}: ${desc} (${gap! > 0 ? '+' : '−'}${pct(Math.abs(gap!))} of equity).`,
      conditions,
      targetExposure: target!,
    };
  }

  return { id, name, version, description, params: { ...p }, lookback, contiguousBars: 2, cadence: 'daily', evaluate };
}
