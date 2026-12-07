import { createHash } from 'crypto';
import { execSync } from 'child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { Pool } from 'pg';
import { config } from '../config';
import { loadCandles } from '../db/candles';
import { floorStep, MIN_NOTIONAL } from '../engine/fill-model';
import { planSpotOrder } from '../engine/planner';
import { drawdowns, EquityPoint } from '../engine/metrics';
import { dailyCloses, isDailyCloseBar, realizedVol } from '../strategy/daily';
import { getStrategy } from '../strategy/registry';
import { Bar, HOUR_MS, StrategyDef } from '../strategy/types';
import { BacktestResult, runBacktest } from './backtest';
import { PERIODS } from './periods';

/**
 * Long-history research runs for H2/H3 (docs/RESEARCH.md §18–§19). Modes:
 *   baseline      reproduce the 2026-12-03 H2/H3 dev+validation results at 10,000 USDT; write a fingerprinted record
 *   coverage      data coverage, gaps and indicator warm-up of Binance BTCUSDT spot 1h bars
 *   pre-holdout   continuous run from the first tradable month to 2025-07-01, calendar years, rolling 12 months,
 *                 dev and validation, at every practical balance
 *   holdout       ONE-TIME final evaluation 2025-07-01..2026-12-01 plus post-holdout data, labelled separately.
 *                 Needs ALLOW_HOLDOUT=1 and the frozen-rules hash; every opening is appended to docs/HOLDOUT_LOG.md.
 * Usage: node dist/backtest/long-history.js <mode> [outDir]
 */

const REPO = resolve(__dirname, '../../..');
const DAY = 86_400_000;
export const STRATS = ['trend_sma100d@1', 'voltarget_50@1'] as const;
export const BALANCES = [90, 500, 1000, 10_000];
/** First full month after both indicators are warm (H2 needs 100 daily closes from the 2017-08-17 listing). */
export const TRADABLE_START = Date.UTC(2017, 11, 1);
export const HOLDOUT_END = PERIODS.holdout[1];
const REPORTED = { 'trend_sma100d@1': { dev: 18551.98, validation: 14058.02 }, 'voltarget_50@1': { dev: 13673.12, validation: 16947.39 } };
const SOURCE_FILES = [
  'server/src/strategy/daily.ts', 'server/src/strategy/types.ts', 'server/src/strategy/registry.ts',
  'server/src/backtest/backtest.ts', 'server/src/backtest/periods.ts', 'server/src/engine/fill-model.ts',
  'server/src/engine/metrics.ts', 'server/src/config.ts', 'server/src/db/candles.ts', 'server/src/backtest/long-history.ts',
];

const iso = (t: number) => new Date(t).toISOString().replace(':00.000Z', 'Z');
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

export function sourceFingerprint() {
  const files: Record<string, string> = {};
  for (const f of SOURCE_FILES) files[f] = sha(readFileSync(join(REPO, f)));
  let head = 'unknown';
  let dirty: string[] = [];
  try {
    head = execSync('git rev-parse HEAD', { cwd: REPO }).toString().trim();
    dirty = execSync(`git status --porcelain -- ${SOURCE_FILES.join(' ')}`, { cwd: REPO }).toString().trim().split('\n').filter(Boolean);
  } catch { /* not a git checkout */ }
  return { gitHead: head, uncommittedSourceFiles: dirty, files, combined: sha(Object.entries(files).map(([k, v]) => `${k}:${v}`).join('\n')) };
}

export function dataFingerprint(bars: Bar[], from: number, to: number) {
  const used = bars.filter((b) => b.openTime >= from && b.openTime < to);
  const missing = (used.length ? (used[used.length - 1].openTime - used[0].openTime) / HOUR_MS + 1 : 0) - used.length;
  return {
    venue: 'binance spot', symbol: 'BTCUSDT', interval: '1h',
    from: iso(from), to: iso(to), bars: used.length, missingHours: missing,
    firstBar: used.length ? iso(used[0].openTime) : null, lastBar: used.length ? iso(used[used.length - 1].openTime) : null,
    ohlcSha256: sha(used.map((b) => `${b.openTime},${b.open},${b.high},${b.low},${b.close}`).join('\n')),
  };
}

// ------------------------------------------------------------------------------------------------ metrics

export interface Underwater { maxDays: number; maxFrom: string | null; maxTo: string | null; recovered: boolean; shareOfTime: number; share10: number }

/** Longest peak-to-recovery stretch (or peak-to-end if never recovered) and the share of points below the prior peak. */
export function underwater(points: EquityPoint[]): Underwater {
  let peak = -Infinity;
  let peakTs = 0;
  let inDd = false;
  let best = { len: 0, from: 0, to: 0, recovered: true };
  let below = 0;
  let deep = 0;
  for (const p of points) {
    if (p.equity >= peak) {
      if (inDd && p.ts - peakTs > best.len) best = { len: p.ts - peakTs, from: peakTs, to: p.ts, recovered: true };
      peak = p.equity;
      peakTs = p.ts;
      inDd = false;
    } else {
      below++;
      if (p.equity < peak * 0.9) deep++;
      inDd = true;
    }
  }
  const last = points[points.length - 1];
  if (last && inDd && last.ts - peakTs > best.len) best = { len: last.ts - peakTs, from: peakTs, to: last.ts, recovered: false };
  return {
    maxDays: best.len / DAY,
    maxFrom: best.len ? day(best.from) : null,
    maxTo: best.len ? day(best.to) : null,
    recovered: best.recovered,
    shareOfTime: points.length ? below / points.length : 0,
    share10: points.length ? deep / points.length : 0, // share of hours at least 10 % below the prior peak
  };
}

/** Buy & hold WITH costs: one market buy at the first bar's open + slippage, 10 bps fee in BTC, step/min-notional enforced, marked at each close. */
export function buyHoldWithCosts(bars: Bar[], start: number, end: number, capital: number) {
  const inP = bars.filter((b) => b.openTime >= start && b.openTime < end);
  const px = inP[0].open * (1 + config.backtestSlippageBps / 1e4);
  const qty = floorStep(capital / px);
  const ok = qty * px >= MIN_NOTIONAL;
  const btc = ok ? qty * (1 - config.feeBps / 1e4) : 0;
  const usdt = ok ? capital - qty * px : capital;
  const curve: EquityPoint[] = [{ ts: start, equity: capital }, ...inP.map((b) => ({ ts: b.openTime + HOUR_MS, equity: usdt + btc * b.close }))];
  const endEq = curve[curve.length - 1].equity;
  return { endEquity: endEq, net: endEq - capital, netReturn: endEq / capital - 1, fees: ok ? qty * px * (config.feeBps / 1e4) : 0, maxDrawdown: drawdowns(curve.map((p) => p.equity)).max, underwater: underwater(curve), curve };
}

export function summarize(r: BacktestResult, capital: number) {
  const m = r.metrics;
  return {
    endEquity: m.endEquity, net: m.endEquity - capital, netReturn: m.netReturn, fees: m.fees, maxDrawdown: m.maxDrawdown,
    underwater: underwater(r.points), fills: m.fills ?? 0, roundTrips: m.closedTrades, skippedMinOrder: r.counts.SKIP_MIN_ORDER ?? 0,
    gapBars: r.counts.GAP ?? 0, skipDecisions: r.counts.SKIP ?? 0, avgExposure: m.avgExposure, cagr: m.cagr,
    expMatched: r.benchmarks.exposureMatched, expMatchedMaxDD: r.benchmarks.exposureMatchedMaxDrawdown,
    buyHoldNoCost: r.benchmarks.buyHold, buyHoldNoCostMaxDD: r.benchmarks.buyHoldMaxDrawdown,
  };
}

/** Value of a curve at the last point with ts <= t (the curve is hourly). */
function valueAt(points: EquityPoint[], t: number): number | null {
  let lo = 0;
  let hi = points.length - 1;
  if (!points.length || points[0].ts > t) return null;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (points[mid].ts <= t) lo = mid; else hi = mid - 1;
  }
  return points[lo].equity;
}

function windowStats(points: EquityPoint[], from: number, to: number) {
  const seg = points.filter((p) => p.ts >= from && p.ts <= to);
  const a = valueAt(points, from);
  const b = valueAt(points, to);
  return { ret: a && b ? b / a - 1 : null, maxDD: seg.length ? drawdowns(seg.map((p) => p.equity)).max : null };
}

export function calendarYears(points: EquityPoint[], bh: EquityPoint[], start: number, end: number) {
  const out: Record<string, unknown>[] = [];
  for (let y = new Date(start).getUTCFullYear(); y <= new Date(end - 1).getUTCFullYear(); y++) {
    const from = Math.max(start, Date.UTC(y, 0, 1));
    const to = Math.min(end, Date.UTC(y + 1, 0, 1));
    const s = windowStats(points, from, to);
    const h = windowStats(bh, from, to);
    out.push({ year: y, from: day(from), to: day(to), partial: from !== Date.UTC(y, 0, 1) || to !== Date.UTC(y + 1, 0, 1), ret: s.ret, maxDD: s.maxDD, bhRet: h.ret, bhMaxDD: h.maxDD });
  }
  return out;
}

/** 12-month windows starting on the 1st of every month that fit completely inside [start, end). */
export function rolling12m(points: EquityPoint[], bh: EquityPoint[], start: number, end: number) {
  const rows: { from: string; ret: number; bhRet: number; maxDD: number }[] = [];
  const d0 = new Date(start);
  for (let k = 0; ; k++) {
    const from = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth() + k, 1);
    const to = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth() + k + 12, 1);
    if (to > end) break;
    if (from < start) continue;
    const s = windowStats(points, from, to);
    const h = windowStats(bh, from, to);
    rows.push({ from: day(from), ret: s.ret!, bhRet: h.ret!, maxDD: s.maxDD! });
  }
  const rs = rows.map((r) => r.ret).sort((a, b) => a - b);
  const q = (p: number) => rs[Math.min(rs.length - 1, Math.floor(p * (rs.length - 1)))];
  const worst = rows.reduce((w, r) => (r.ret < w.ret ? r : w), rows[0]);
  const best = rows.reduce((w, r) => (r.ret > w.ret ? r : w), rows[0]);
  return {
    windows: rows.length, negative: rows.filter((r) => r.ret < 0).length, beatBuyHold: rows.filter((r) => r.ret > r.bhRet).length,
    min: rs[0], p25: q(0.25), median: q(0.5), p75: q(0.75), max: rs[rs.length - 1],
    worst, best, worstMaxDD: Math.max(...rows.map((r) => r.maxDD)), rows,
  };
}

// ------------------------------------------------------------------------------------------------ data

async function loadAll(pool: Pool) {
  const bars = await loadCandles(pool, 'binance', 'BTCUSDT', Date.UTC(2017, 0, 1), Date.now());
  // Only fully closed bars: the last stored bar must have closed before now.
  const closed = bars.filter((b) => b.openTime + HOUR_MS <= Date.now());
  return closed;
}

const run = (s: StrategyDef, bars: Bar[], start: number, end: number, capital: number, slip = config.backtestSlippageBps) =>
  runBacktest(s, bars, new Map(), new Map(), { startTime: start, endTime: end, capital, feeBps: config.feeBps, slippageBps: slip, maxExposure: 1 });

const costModel = () => ({
  decision: 'close of the 23:00 UTC hourly bar (= UTC daily close)', fill: 'open of the next 1h bar', slippageBps: config.backtestSlippageBps,
  feeBps: config.feeBps, feeAsset: 'BTC on buys, USDT on sells (no BNB discount)', lotStepBtc: 0.00001, minNotionalUsdt: MIN_NOTIONAL,
  maxExposure: 1, benchmarks: 'buy & hold reported with costs (one buy: next-open + slippage + fee) and without; exposure-matched and cash without costs',
});

// ------------------------------------------------------------------------------------------------ modes

async function baseline(pool: Pool, outDir: string) {
  const bars = await loadAll(pool);
  const results: Record<string, unknown> = {};
  for (const id of STRATS) {
    for (const period of ['dev', 'validation'] as const) {
      const [start, end] = PERIODS[period];
      const r = run(getStrategy(id), bars, start, end, 10_000);
      const reported = REPORTED[id][period];
      results[`${id}/${period}`] = {
        reported, reproduced: Number(r.metrics.endEquity.toFixed(2)), match: Number(r.metrics.endEquity.toFixed(2)) === reported,
        fills: r.metrics.fills, roundTrips: r.metrics.closedTrades, fees: Number(r.metrics.fees.toFixed(2)), maxDrawdown: r.metrics.maxDrawdown,
        warmupFrom: iso(start - (getStrategy(id).lookback - 1) * HOUR_MS), data: dataFingerprint(bars, start - getStrategy(id).lookback * HOUR_MS, end),
      };
    }
  }
  const rec = {
    kind: 'H2/H3 baseline reproduction', createdAt: new Date().toISOString(), capital: 10_000, independentRuns: 'dev and validation each start from 10,000 USDT in cash',
    strategies: Object.fromEntries(STRATS.map((id) => [id, getStrategy(id).params])), costModel: costModel(), periods: { dev: PERIODS.dev.map(iso), validation: PERIODS.validation.map(iso) },
    source: sourceFingerprint(), command: 'cd server && pnpm build && node --env-file=../.env dist/backtest/long-history.js baseline ../docs/baselines',
    results,
  };
  mkdirSync(outDir, { recursive: true });
  const f = join(outDir, 'h2-h3-baseline.json');
  writeFileSync(f, JSON.stringify(rec, null, 2) + '\n');
  console.table(Object.entries(results).map(([k, v]) => ({ run: k, ...(v as object), data: undefined })));
  console.log(`-> ${f}`);
}

async function coverage(pool: Pool) {
  const bars = await loadAll(pool);
  const gaps: { after: string; resume: string; missingHours: number }[] = [];
  for (let i = 1; i < bars.length; i++) {
    const d = (bars[i].openTime - bars[i - 1].openTime) / HOUR_MS - 1;
    if (d > 0) gaps.push({ after: iso(bars[i - 1].openTime), resume: iso(bars[i].openTime), missingHours: d });
  }
  const byYear: Record<string, { gaps: number; hours: number; missingDailyCloses: number }> = {};
  for (const g of gaps) {
    const y = g.after.slice(0, 4);
    byYear[y] ??= { gaps: 0, hours: 0, missingDailyCloses: 0 };
    byYear[y].gaps++;
    byYear[y].hours += g.missingHours;
  }
  const have = new Set(bars.map((b) => b.openTime));
  const missingCloses: string[] = [];
  for (let t = Math.ceil(bars[0].openTime / DAY) * DAY - HOUR_MS; t <= bars[bars.length - 1].openTime; t += DAY) {
    if (!have.has(t)) {
      missingCloses.push(day(t));
      const y = day(t).slice(0, 4);
      byYear[y] ??= { gaps: 0, hours: 0, missingDailyCloses: 0 };
      byYear[y].missingDailyCloses++;
    }
  }
  // Warm-up: first daily close at which each strategy has valid inputs, and days without valid inputs afterwards.
  const h2 = getStrategy('trend_sma100d@1');
  const h3 = getStrategy('voltarget_50@1');
  let h2First: string | null = null;
  let h3First: string | null = null;
  const h2Invalid: string[] = [];
  const h3Invalid: string[] = [];
  for (let i = 0; i < bars.length; i++) {
    if (!isDailyCloseBar(bars[i].openTime)) continue;
    const w2 = bars.slice(Math.max(0, i - h2.lookback + 1), i + 1);
    const ok2 = w2.length >= 100 * 24 - 23 && dailyCloses(w2, 100).closes.every((c) => c !== null);
    const w3 = bars.slice(Math.max(0, i - h3.lookback + 1), i + 1);
    const v = realizedVol(w3, 720);
    const ok3 = v.vol !== null && v.n >= 700;
    const d = day(bars[i].openTime + HOUR_MS);
    if (ok2 && !h2First) h2First = d; else if (!ok2 && h2First) h2Invalid.push(d);
    if (ok3 && !h3First) h3First = d; else if (!ok3 && h3First) h3Invalid.push(d);
  }
  const ranges = (ds: string[]) => {
    const out: string[] = [];
    let a = ds[0];
    for (let k = 1; k <= ds.length; k++) {
      if (k === ds.length || Date.parse(ds[k]) - Date.parse(ds[k - 1]) !== DAY) {
        out.push(a === ds[k - 1] ? a : `${a}..${ds[k - 1]}`);
        a = ds[k];
      }
    }
    return ds.length ? out : [];
  };
  const report = {
    firstBar: iso(bars[0].openTime), lastClosedBar: iso(bars[bars.length - 1].openTime), lastClose: iso(bars[bars.length - 1].openTime + HOUR_MS),
    bars: bars.length, expected: (bars[bars.length - 1].openTime - bars[0].openTime) / HOUR_MS + 1,
    gaps: gaps.length, missingHours: gaps.reduce((a, g) => a + g.missingHours, 0), largestGaps: [...gaps].sort((a, b) => b.missingHours - a.missingHours).slice(0, 8),
    lastGap: gaps[gaps.length - 1], byYear, missingDailyCloseBars: missingCloses,
    h2: { firstValidDailyClose: h2First, invalidDailyClosesAfterWarmup: h2Invalid.length, invalidRanges: ranges(h2Invalid) },
    h3: { firstValidDailyClose: h3First, invalidDailyClosesAfterWarmup: h3Invalid.length, invalidRanges: ranges(h3Invalid) },
    tradableStart: iso(TRADABLE_START),
  };
  console.log(JSON.stringify(report, null, 2));
  return report;
}

function segmentRuns(bars: Bar[], segments: Record<string, [number, number]>) {
  const out: Record<string, Record<string, Record<string, unknown>>> = {};
  for (const [seg, [start, end]] of Object.entries(segments)) {
    out[seg] = {};
    for (const capital of BALANCES) {
      const bh = buyHoldWithCosts(bars, start, end, capital);
      const row: Record<string, unknown> = {
        cash: { endEquity: capital, net: 0 },
        buyHold: { endEquity: bh.endEquity, net: bh.net, netReturn: bh.netReturn, fees: bh.fees, maxDrawdown: bh.maxDrawdown, underwater: bh.underwater },
      };
      for (const id of STRATS) row[id] = summarize(run(getStrategy(id), bars, start, end, capital), capital);
      out[seg][capital] = row;
    }
  }
  return out;
}

function continuous(bars: Bar[], start: number, end: number) {
  const out: Record<string, unknown> = {};
  for (const capital of BALANCES) {
    const bh = buyHoldWithCosts(bars, start, end, capital);
    const per: Record<string, unknown> = {};
    for (const id of STRATS) {
      const r = run(getStrategy(id), bars, start, end, capital);
      const stress = run(getStrategy(id), bars, start, end, capital, config.backtestSlippageBps * 2);
      per[id] = {
        ...summarize(r, capital), stress6bps: { endEquity: stress.metrics.endEquity, netReturn: stress.metrics.netReturn },
        years: calendarYears(r.points, bh.curve, start, end), rolling12m: rolling12m(r.points, bh.curve, start, end),
      };
    }
    out[capital] = {
      buyHold: { endEquity: bh.endEquity, net: bh.net, netReturn: bh.netReturn, fees: bh.fees, maxDrawdown: bh.maxDrawdown, underwater: bh.underwater, years: calendarYears(bh.curve, bh.curve, start, end), rolling12m: { ...rolling12m(bh.curve, bh.curve, start, end), rows: undefined } },
      ...per,
    };
  }
  return out;
}

async function preHoldout(pool: Pool, outDir: string) {
  const bars = await loadAll(pool);
  const end = PERIODS.holdout[0];
  const rec = {
    kind: 'H2/H3 long history before the holdout', createdAt: new Date().toISOString(), costModel: costModel(), source: sourceFingerprint(),
    data: dataFingerprint(bars, TRADABLE_START - 2500 * HOUR_MS, end),
    continuous: { from: iso(TRADABLE_START), to: iso(end), results: continuous(bars, TRADABLE_START, end) },
    segments: segmentRuns(bars, { dev: [...PERIODS.dev] as [number, number], validation: [...PERIODS.validation] as [number, number] }),
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'h2-h3-long-history-pre-holdout.json'), JSON.stringify(rec, null, 2) + '\n');
  console.log(`-> ${join(outDir, 'h2-h3-long-history-pre-holdout.json')}`);
}

/** The frozen rules text lives in docs/RESEARCH.md between these markers; its hash must equal FROZEN_RULES_SHA256. */
const FREEZE_START = '<!-- H2H3-HOLDOUT-FREEZE:BEGIN -->';
const FREEZE_END = '<!-- H2H3-HOLDOUT-FREEZE:END -->';
export function frozenRulesHash(): string | null {
  const t = readFileSync(join(REPO, 'docs/RESEARCH.md'), 'utf8');
  const a = t.indexOf(FREEZE_START);
  const b = t.indexOf(FREEZE_END);
  return a >= 0 && b > a ? sha(t.slice(a, b + FREEZE_END.length)) : null;
}

async function holdout(pool: Pool, outDir: string) {
  if (process.env.ALLOW_HOLDOUT !== '1') throw new Error('Holdout is reserved: set ALLOW_HOLDOUT=1 for the one-time final evaluation.');
  const expected = process.env.FROZEN_RULES_SHA256;
  const actual = frozenRulesHash();
  if (!actual || actual !== expected) throw new Error(`Frozen rules hash mismatch: docs/RESEARCH.md freeze block ${actual} vs FROZEN_RULES_SHA256=${expected}. Freeze first.`);
  const logFile = join(REPO, 'docs/HOLDOUT_LOG.md');
  const prior = existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter((l) => l.startsWith('| 20')).length : 0;
  const bars = await loadAll(pool);
  const [hs, he] = PERIODS.holdout;
  const lastClose = bars[bars.length - 1].openTime + HOUR_MS;
  const src = sourceFingerprint();
  if (!existsSync(logFile)) writeFileSync(logFile, '# Holdout log\n\nEvery run that reads results from the reserved holdout (2025-07-01..2026-12-01) is recorded here. The first row is the one-time final evaluation; later rows are labelled re-runs.\n\n| Opened at (UTC) | Run | Rules hash | Source fingerprint | Command |\n|---|---|---|---|---|\n');
  appendFileSync(logFile, `| ${new Date().toISOString()} | ${prior === 0 ? 'FINAL EVALUATION (first opening)' : `re-run #${prior} after opening — ${process.env.HOLDOUT_RERUN_NOTE ?? 'no note'}`} | ${actual.slice(0, 16)}… | ${src.combined.slice(0, 16)}… | \`ALLOW_HOLDOUT=1 FROZEN_RULES_SHA256=… node dist/backtest/long-history.js holdout\` |\n`);
  const rec = {
    kind: prior === 0 ? 'H2/H3 one-time holdout evaluation' : `H2/H3 holdout re-run #${prior} (holdout already opened; not an untouched test)`,
    createdAt: new Date().toISOString(), frozenRulesSha256: actual, costModel: costModel(), source: src,
    data: dataFingerprint(bars, hs - 2500 * HOUR_MS, lastClose),
    holdout: { from: iso(hs), to: iso(he), results: segmentRuns(bars, { holdout: [hs, he] }).holdout, continuousDetail: continuous(bars, hs, he) },
    postHoldout: { label: 'fully closed data after the holdout, not part of any test', from: iso(he), to: iso(lastClose), results: segmentRuns(bars, { post: [he, lastClose] }).post },
    fullContinuous: { label: 'continuous single-balance run over everything (includes the opened holdout)', from: iso(TRADABLE_START), to: iso(lastClose), results: continuous(bars, TRADABLE_START, lastClose) },
  };
  mkdirSync(outDir, { recursive: true });
  const f = join(outDir, prior === 0 ? 'h2-h3-holdout-final.json' : `h2-h3-holdout-rerun-${prior}.json`);
  writeFileSync(f, JSON.stringify(rec, null, 2) + '\n');
  console.log(`-> ${f}`);
}


/**
 * The decline to ~42k: locate peak/trough in the 1h data, replay H2/H3 continuously from TRADABLE_START (one balance,
 * historical replay — NOT the paper bot), and report their daily state, fills and drawdowns around the decline.
 */
async function decline(pool: Pool, outDir: string) {
  const bars = await loadAll(pool);
  const after = (t: number) => bars.filter((b) => b.openTime >= t);
  const maxHigh = (bs: Bar[]) => bs.reduce((m, b) => (b.high > m.high ? b : m));
  const minLow = (bs: Bar[]) => bs.reduce((m, b) => (b.low < m.low ? b : m));
  const ath = maxHigh(after(Date.UTC(2025, 0, 1)));
  const trough = minLow(after(ath.openTime));
  const recentHigh = maxHigh(bars.filter((b) => b.openTime >= Date.UTC(2026, 6, 1) && b.openTime < trough.openTime));
  const first42 = after(ath.openTime).find((b) => b.low <= 42_000) ?? null;
  const lastClose = bars[bars.length - 1].openTime + HOUR_MS;
  const capital = Number(process.env.DECLINE_CAPITAL ?? 1000);
  const from = recentHigh.openTime - 30 * DAY;
  const closeAt = new Map(bars.map((b) => [b.openTime + HOUR_MS, b.close]));
  const out: Record<string, unknown> = {
    label: 'historical replay (backtest rules on stored Binance spot 1h bars); not decisions recorded by the paper bot',
    capital, peak: { time: iso(ath.openTime), high: ath.high }, recentHigh: { time: iso(recentHigh.openTime), high: recentHigh.high },
    trough: { time: iso(trough.openTime), low: trough.low }, first42kTouch: first42 && { time: iso(first42.openTime), low: first42.low },
    peakToTrough: trough.low / ath.high - 1, recentHighToTrough: trough.low / recentHigh.high - 1, lastClose: iso(lastClose), lastPrice: bars[bars.length - 1].close,
  };
  for (const id of STRATS) {
    const s = getStrategy(id);
    const r = run(s, bars, TRADABLE_START, lastClose, capital);
    const daily = r.points.filter((p) => p.ts >= from && p.ts % DAY === 0).map((p) => {
      const i = bars.findIndex((b) => b.openTime + HOUR_MS === p.ts);
      const w = bars.slice(Math.max(0, i - s.lookback + 1), i + 1);
      const ev = s.evaluate({ bars: w, coinbase: new Map(), premium: new Map(), position: null, exposure: p.exposure });
      const c = Object.fromEntries(ev.conditions.map((x) => [x.key, x]));
      return { date: day(p.ts - DAY), close: closeAt.get(p.ts), equity: p.equity, btcShareAfterClose: p.exposure,
        sma: c.sma?.threshold ?? null, vol: c.realized_vol?.value ?? null, target: id.startsWith('vol') ? c.target_exposure?.value ?? null : (c.sma && c.sma.value! > c.sma.threshold! ? 1 : 0) };
    });
    const seg = (a: number, b: number) => {
      const pts = r.points.filter((p) => p.ts >= a && p.ts <= b + HOUR_MS);
      return { ret: (valueAt(r.points, b + HOUR_MS) ?? 0) / (valueAt(r.points, a) ?? 1) - 1, maxDD: drawdowns(pts.map((p) => p.equity)).max };
    };
    out[id] = {
      fillsInWindow: r.fillLog.filter((f) => f.ts >= from).map((f) => ({ time: iso(f.ts), side: f.side, qty: f.qty, price: Number(f.price.toFixed(2)), quote: Number(f.quoteQty.toFixed(2)), fee: Number(f.feeUsdt.toFixed(4)), btcAfter: f.btcAfter, usdtAfter: Number(f.usdtAfter.toFixed(2)) })),
      peakToTrough: seg(ath.openTime, trough.openTime), recentHighToTrough: seg(recentHigh.openTime, trough.openTime), troughToNow: seg(trough.openTime, lastClose - HOUR_MS),
      daily,
    };
  }
  const bhSeg = (a: Bar, b: Bar) => ({ ret: b.low / a.high - 1 });
  out.btc = { peakToTrough: bhSeg(ath, trough), recentHighToTrough: bhSeg(recentHigh, trough), closeAtPeakBar: ath.close, closeAtTroughBar: trough.close };
  mkdirSync(outDir, { recursive: true });
  const f = join(outDir, `decline-replay-${capital}.json`);
  writeFileSync(f, JSON.stringify(out, null, 2) + '\n');
  console.log(`-> ${f}`);
}

/**
 * Audit export (docs/RESEARCH.md §21): for representative daily closes, what the TypeScript strategy computed, the
 * account snapshot of the continuous 1,000 USDT replay just before the decision, the shared planner's order and the
 * backtest's actual fill. tools/audit_independent.py recomputes all of it from raw SQL and compares.
 */
async function audit(pool: Pool, outDir: string) {
  const bars = await loadAll(pool);
  const lastClose = bars[bars.length - 1].openTime + HOUR_MS;
  const dates = (process.env.AUDIT_DATES ?? '2026-11-05,2026-12-03,2020-03-12,2018-02-08,2018-02-09').split(',');
  const out: Record<string, unknown>[] = [];
  for (const id of STRATS) {
    const s = getStrategy(id);
    const r = run(s, bars, TRADABLE_START, lastClose, 1000);
    for (const d of dates) {
      const dc = Date.parse(`${d}T23:00:00Z`);
      const i = bars.findIndex((b) => b.openTime === dc);
      const before = [...r.fillLog].reverse().find((f) => f.ts <= dc);
      const acct = before ? { usdt: before.usdtAfter, btc: before.btcAfter } : { usdt: 1000, btc: 0 };
      if (i < 0) {
        out.push({ strategy: id, date: d, dailyCloseBar: iso(dc), present: false, note: 'daily-close bar missing in Binance data: no decision possible', account: acct, fill: r.fillLog.find((f) => f.ts === dc + HOUR_MS) ?? null });
        continue;
      }
      const w = bars.slice(Math.max(0, i - s.lookback + 1), i + 1);
      const bar = bars[i];
      const eq = acct.usdt + acct.btc * bar.close;
      const exposure = eq > 0 ? (acct.btc * bar.close) / eq : 0;
      const pos = acct.btc * bar.close >= MIN_NOTIONAL ? { qty: acct.btc, entryPrice: 0, entryTime: 0, stopPrice: null } : null;
      const ev = s.evaluate({ bars: w, coinbase: new Map(), premium: new Map(), position: pos, exposure });
      const c = Object.fromEntries(ev.conditions.map((x) => [x.key, { value: x.value, threshold: x.threshold, met: x.met }]));
      const plan = planSpotOrder(ev, acct, bar.close, 1);
      const fill = r.fillLog.find((f) => f.ts === dc + HOUR_MS) ?? null;
      out.push({ strategy: id, date: d, dailyCloseBar: iso(dc), present: true, close: bar.close, nextOpen: bars[i + 1]?.openTime === dc + HOUR_MS ? bars[i + 1].open : null,
        account: acct, exposure, signal: ev.signal, action: ev.action, targetExposure: ev.targetExposure ?? null, conditions: c, plan, fill });
    }
  }
  mkdirSync(outDir, { recursive: true });
  const f = join(outDir, 'audit-engine.json');
  writeFileSync(f, JSON.stringify(out, null, 2) + '\n');
  console.log(`-> ${f}`);
}

async function main() {
  const mode = process.argv[2];
  const outDir = resolve(process.argv[3] ?? join(REPO, 'docs/baselines'));
  const pool = new Pool({ connectionString: config.databaseUrl });
  try {
    if (mode === 'baseline') await baseline(pool, outDir);
    else if (mode === 'coverage') await coverage(pool);
    else if (mode === 'pre-holdout') await preHoldout(pool, outDir);
    else if (mode === 'holdout') await holdout(pool, outDir);
    else if (mode === 'audit') await audit(pool, outDir);
    else if (mode === 'decline') await decline(pool, outDir);
    else if (mode === 'rules-hash') console.log(frozenRulesHash());
    else throw new Error('mode: baseline | coverage | pre-holdout | holdout | rules-hash');
  } finally {
    await pool.end();
  }
}

if (require.main === module) void main().catch((e) => { console.error(e); process.exit(1); });
