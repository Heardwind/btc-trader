import { dailyCloses, isDailyCloseBar } from './daily';
import { Condition, HOUR_MS, StrategyDef, StrategyInput, StrategyResult } from './types';

/**
 * H6 — buy the n-day low close, hold one day (docs/RESEARCH.md §16).
 * Source rule: Padyšák & Vojtko, "Seasonality, Trend-following, and Mean reversion in Bitcoin" (SSRN 4081000), the
 * "at MIN" strategy: long for one day when the daily close equals the minimum of the last 10 daily closes.
 * Our choices (pre-registered): Binance 00:00 UTC closes, 100 % of equity, fills at the next hourly open; consecutive
 * signal days keep the position instead of selling and re-buying.
 */

const DAY_MS = 24 * HOUR_MS;

export interface ExtremeParams {
  days: number; // channel length in daily closes, today included (source: 10)
}

export function makeLowCloseReversion(id: string, name: string, version: number, description: string, p: ExtremeParams): StrategyDef {
  const lookback = p.days * 24 + 24;

  function evaluate(input: StrategyInput): StrategyResult {
    const { bars, position } = input;
    const bar = bars[bars.length - 1];
    const provisional = !isDailyCloseBar(bar.openTime);
    const hrs = ((DAY_MS - ((bar.openTime + HOUR_MS) % DAY_MS)) % DAY_MS) / HOUR_MS;
    const { closes } = dailyCloses(bars, p.days);
    const complete = closes.every((c) => c !== null);
    const prevMin = complete ? Math.min(...(closes.slice(0, -1) as number[])) : null;
    const close = bar.close;
    const atMin = prevMin === null ? null : close <= prevMin;
    const inPos = !!position && position.qty > 0;
    const conditions: Condition[] = [
      { key: 'daily_close', label: 'UTC daily close reached (00:00); hours left', met: !provisional, value: provisional ? hrs : 0, threshold: null, op: 'info', unit: 'h', role: 'filter' },
      { key: 'at_min', label: `${provisional ? 'Price' : 'Daily close'} at or below the lowest of the previous ${p.days - 1} daily closes (a ${p.days}-day low)`, met: atMin, value: close, threshold: prevMin, op: '<=', unit: 'USDT', role: inPos ? 'exit' : 'entry' },
      { key: 'history', label: `Daily closes available (of ${p.days})`, met: complete, value: closes.filter((c) => c !== null).length, threshold: p.days, op: '>=', unit: 'days', role: 'filter' },
    ];
    const vs = prevMin === null ? `${p.days}-day low unavailable` : `close ${close.toFixed(2)} vs previous ${p.days - 1}-day low ${prevMin.toFixed(2)}`;
    if (provisional) {
      return { signal: 'NONE', action: inPos ? 'HOLD' : 'STAY_CASH', reason: `${inPos ? 'Holding until' : 'Decides at'} the 00:00 UTC daily close (${hrs}h). Now ${vs}${atMin ? ' — a new low here would (re)arm a one-day hold' : ''}.`, conditions };
    }
    if (inPos) {
      if (atMin) return { signal: 'NONE', action: 'HOLD', reason: `Another ${p.days}-day low: hold one more day (${vs}).`, conditions };
      return { signal: 'EXIT', action: 'SELL', reason: `One-day hold over: ${atMin === null ? vs : `no new ${p.days}-day low (${vs})`}.`, conditions };
    }
    if (atMin === null) return { signal: 'NONE', action: 'SKIP', reason: `Skipped: ${vs} (missing daily closes).`, conditions };
    if (atMin) return { signal: 'ENTER', action: 'BUY', reason: `${p.days}-day low close: buy for one day (${vs}).`, conditions };
    return { signal: 'NONE', action: 'STAY_CASH', reason: `No ${p.days}-day low (${vs}).`, conditions };
  }

  return { id, name, version, description, params: { ...p }, lookback, contiguousBars: 2, cadence: 'daily', evaluate };
}
