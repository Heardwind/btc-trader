import { Bar, Condition, HOUR_MS, StrategyDef, StrategyInput, StrategyResult } from './types';

/**
 * Hourly Donchian breakout family, long/flat, decided at the close of each Binance 1h bar.
 *
 * Pre-registered rules (do not change without bumping version):
 *  ENTRY   close > highest high of the previous `entryLookback` bars
 *  FILTERS (optional, all must pass to enter; otherwise SKIP)
 *    flow      taker-buy share of the breakout bar >= minTakerShare
 *              AND bar quote volume >= minVolRatio x median of previous 24 bars
 *    coinbase  Coinbase BTC-USD close of the same hour >= cbTolerance x its own previous-24h high
 *    premium   perp premium index close < its `premiumPctile` percentile over previous `premiumWindow` hours
 *  EXIT    close < lowest low of the previous `exitLookback` bars, OR close <= stop
 *  STOP    fixed at entry: entry close - stopAtr x ATR(atrPeriod)
 *  SIZE    target exposure = 100% of equity (capped by the risk limit), no leverage
 */
export interface BreakoutParams {
  entryLookback: number;
  exitLookback: number;
  atrPeriod: number;
  stopAtr: number;
  useFlow: boolean;
  minTakerShare: number;
  minVolRatio: number;
  useCoinbase: boolean;
  cbTolerance: number;
  usePremium: boolean;
  premiumPctile: number;
  premiumWindow: number;
}

export const DEFAULT_PARAMS: BreakoutParams = {
  entryLookback: 24,
  exitLookback: 12,
  atrPeriod: 24,
  stopAtr: 2.5,
  useFlow: false,
  minTakerShare: 0.52,
  minVolRatio: 1.0,
  useCoinbase: false,
  cbTolerance: 0.999,
  usePremium: false,
  premiumPctile: 0.95,
  premiumWindow: 720,
};

const fmt = (n: number, d = 0) => n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (n: number, d = 1) => `${(n * 100).toFixed(d)}%`;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export function atr(bars: Bar[], period: number): number {
  const n = bars.length;
  let sum = 0;
  for (let i = n - period; i < n; i++) {
    const b = bars[i];
    const prevClose = bars[i - 1]?.close ?? b.open;
    sum += Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
  }
  return sum / period;
}

export function makeBreakout(id: string, name: string, version: number, description: string, overrides: Partial<BreakoutParams>): StrategyDef {
  const p: BreakoutParams = { ...DEFAULT_PARAMS, ...overrides };
  const lookback = Math.max(p.entryLookback, p.exitLookback, p.atrPeriod + 1, 24) + 1;

  function evaluate(input: StrategyInput): StrategyResult {
    const { bars, position } = input;
    if (bars.length < lookback) throw new Error(`need ${lookback} bars, got ${bars.length}`);
    const bar = bars[bars.length - 1];
    const prior = bars.slice(-1 - p.entryLookback, -1);
    const conditions: Condition[] = [];

    // ---------- In position: exits only ----------
    if (position && position.qty > 0) {
      const exitWin = bars.slice(-1 - p.exitLookback, -1);
      const channelLow = Math.min(...exitWin.map((b) => b.low));
      const channelHit = bar.close < channelLow;
      conditions.push({ key: 'exit_channel', label: `Close below ${p.exitLookback}h low`, met: channelHit, value: bar.close, threshold: channelLow, op: '<', unit: 'USDT', role: 'exit' });
      const stop = position.stopPrice;
      const stopHit = stop !== null && bar.close <= stop;
      conditions.push({ key: 'exit_stop', label: 'Close at/below initial stop', met: stop === null ? null : stopHit, value: bar.close, threshold: stop, op: '<=', unit: 'USDT', role: 'exit' });
      const pnl = bar.close / position.entryPrice - 1;
      if (channelHit || stopHit) {
        const why = stopHit
          ? `close ${fmt(bar.close)} hit the stop at ${fmt(stop!)}`
          : `close ${fmt(bar.close)} fell below the ${p.exitLookback}h low ${fmt(channelLow)}`;
        return { signal: 'EXIT', action: 'SELL', reason: `Exit: ${why} (${pnl >= 0 ? '+' : ''}${pct(pnl, 2)} vs entry before costs).`, conditions };
      }
      return {
        signal: 'NONE',
        action: 'HOLD',
        reason: `Holding: close ${fmt(bar.close)} is above the ${p.exitLookback}h low ${fmt(channelLow)}${stop !== null ? ` and the stop ${fmt(stop)}` : ''}.`,
        conditions,
      };
    }

    // ---------- Flat: entry + filters ----------
    const hh = Math.max(...prior.map((b) => b.high));
    const breakout = bar.close > hh;
    conditions.push({ key: 'breakout', label: `Close above ${p.entryLookback}h high`, met: breakout, value: bar.close, threshold: hh, op: '>', unit: 'USDT', role: 'entry' });

    const failed: string[] = [];
    const unavailable: string[] = [];

    if (p.useFlow) {
      const share = bar.volume && bar.takerBuyBase !== null ? bar.takerBuyBase / bar.volume : null;
      const shareOk = share === null ? null : share >= p.minTakerShare;
      conditions.push({ key: 'taker_share', label: 'Taker-buy share of bar volume', met: shareOk, value: share, threshold: p.minTakerShare, op: '>=', unit: 'ratio', role: 'filter' });
      if (shareOk === null) unavailable.push('taker-buy share');
      else if (!shareOk) failed.push(`taker-buy share ${pct(share!)} < ${pct(p.minTakerShare, 0)}`);

      const vols = bars.slice(-25, -1).map((b) => b.quoteVolume).filter((v): v is number => v !== null);
      const med = vols.length >= 20 ? median(vols) : null;
      const ratio = med && bar.quoteVolume !== null ? bar.quoteVolume / med : null;
      const volOk = ratio === null ? null : ratio >= p.minVolRatio;
      conditions.push({ key: 'volume_ratio', label: 'Volume vs 24h median', met: volOk, value: ratio, threshold: p.minVolRatio, op: '>=', unit: 'x', role: 'filter' });
      if (volOk === null) unavailable.push('volume history');
      else if (!volOk) failed.push(`volume ${ratio!.toFixed(2)}x median < ${p.minVolRatio}x`);
    }

    if (p.useCoinbase) {
      const cbBar = input.coinbase.get(bar.openTime);
      const cbPrior: Bar[] = [];
      for (let i = 1; i <= p.entryLookback; i++) {
        const b = input.coinbase.get(bar.openTime - i * HOUR_MS);
        if (b) cbPrior.push(b);
      }
      let cbOk: boolean | null = null;
      let cbHigh: number | null = null;
      if (cbBar && cbPrior.length >= p.entryLookback - 2) {
        cbHigh = Math.max(...cbPrior.map((b) => b.high));
        cbOk = cbBar.close >= p.cbTolerance * cbHigh;
      }
      conditions.push({ key: 'coinbase_confirm', label: `Coinbase close vs its ${p.entryLookback}h high`, met: cbOk, value: cbBar?.close ?? null, threshold: cbHigh === null ? null : p.cbTolerance * cbHigh, op: '>=', unit: 'USD', role: 'filter' });
      if (cbOk === null) unavailable.push('Coinbase candles');
      else if (!cbOk) failed.push(`Coinbase did not confirm (close ${fmt(cbBar!.close)} < ${fmt(p.cbTolerance * cbHigh!)})`);
    }

    if (p.usePremium) {
      const prem = input.premium.get(bar.openTime);
      const hist: number[] = [];
      for (let i = 1; i <= p.premiumWindow; i++) {
        const b = input.premium.get(bar.openTime - i * HOUR_MS);
        if (b) hist.push(b.close);
      }
      let premOk: boolean | null = null;
      let thr: number | null = null;
      if (prem && hist.length >= p.premiumWindow * 0.7) {
        thr = quantile(hist, p.premiumPctile);
        premOk = prem.close < thr;
      }
      conditions.push({ key: 'perp_premium', label: `Perp premium below ${Math.round(p.premiumPctile * 100)}th pct (30d)`, met: premOk, value: prem ? prem.close * 1e4 : null, threshold: thr === null ? null : thr * 1e4, op: '<', unit: 'bps', role: 'filter' });
      if (premOk === null) unavailable.push('perp premium');
      else if (!premOk) failed.push(`perps unusually expensive (premium ${(prem!.close * 1e4).toFixed(1)} bps >= ${(thr! * 1e4).toFixed(1)} bps)`);
    }

    if (!breakout) {
      const need = hh / bar.close - 1;
      return { signal: 'NONE', action: 'STAY_CASH', reason: `No breakout: close ${fmt(bar.close)} is ${pct(need, 2)} below the ${p.entryLookback}h high ${fmt(hh)}.`, conditions };
    }
    if (failed.length || unavailable.length) {
      const parts = [...failed, ...unavailable.map((u) => `${u} unavailable`)];
      return { signal: 'NONE', action: 'SKIP', reason: `Skipped breakout: ${parts.join('; ')}.`, conditions };
    }
    const a = atr(bars, p.atrPeriod);
    const stopPrice = bar.close - p.stopAtr * a;
    const confirms = conditions.filter((c) => c.role === 'filter').map((c) => c.label.toLowerCase());
    return {
      signal: 'ENTER',
      action: 'BUY',
      reason: `Breakout: close ${fmt(bar.close)} > ${p.entryLookback}h high ${fmt(hh)}${confirms.length ? `; confirmed by ${confirms.length} filter(s)` : ''}. Stop ${fmt(stopPrice)} (${p.stopAtr}x ATR).`,
      conditions,
      stopPrice,
    };
  }

  return { id, name, version, description, params: { ...p }, lookback, evaluate };
}
