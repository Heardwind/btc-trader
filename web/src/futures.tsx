import { useEffect, useMemo, useState } from 'react';
import { usePoll } from './api';
import { EquitySeries, LinesChart } from './charts';
import { ago, DASH, pct, SERIES, signedUsd, time, usd } from './format';
import { benchFor, DEFAULT_FUT_CAPITAL, findRun, FUT_CAPITAL_OPTIONS, noFeasibleTrades, scopeRuns } from './futures-scope';

// ---- API shapes -----------------------------------------------------------------------------------------
interface CapFeas {
  cap: number;
  leverage: number;
  ok: boolean;
  reason: string | null;
  qty: number;
  notional: number;
  margin: number;
  openFee: number;
  roundTripFee: number;
  freeAfter: number;
  capNotional: number;
  fundableNotional: number;
  minQty: number;
  minNotional: number;
  minQtyForNotional: number;
  minOrderNotional: number;
  minOrderMargin: number;
  exposure: number;
  liqLong: number | null;
  liqShort: number | null;
  maxBtcPriceFor1Step: number;
}
interface FeasResp {
  capital: number;
  snapshotAt: string | null;
  markPrice: number;
  markTime: string | null;
  rules: { stepSize: number; minQty: number; minNotional: number; maintMarginRate: number; takerFeeRate: number; source: Record<string, string> };
  caps: CapFeas[];
  byCapital?: Record<string, CapFeas[]>;
  notes: string[];
}
interface FutMetrics {
  endEquity: number;
  netPnl: number;
  netPct: number;
  maxDrawdownUsdt: number;
  maxDrawdownPct: number;
  longPnl: number;
  shortPnl: number;
  fees: number;
  netFunding: number;
  liquidations: number;
  skipped: number;
  skippedMinimum?: number;
  skippedMargin?: number;
  entryAttempts: number;
  entries: number;
  longEntries: number;
  shortEntries: number;
  roundTrips: number;
  feasible: boolean;
  openAtEnd: { side: string; qty: number; unrealized: number } | null;
}
interface FutRun {
  id: number;
  capital: number | null;
  strategyId: string;
  label: string;
  hypothesis: string;
  sides: 'long_flat' | 'long_short';
  cap: number;
  period: string;
  kind: string;
  variant: string | null;
  metrics: FutMetrics;
  equity: [number, number][] | null;
  skipExamples: { reason: string; time: number; stage: string; side: string }[];
}
interface FutBtResp {
  capital: number;
  periods: { key: string; start: number; end: number; status: string }[];
  costModel: { takerFeeRate: number; slipBps: number; maintMarginRate: number; source: Record<string, string> } | null;
  runs: FutRun[];
  benchmarks: Record<string, Bench>;
  benchmarksByCapital?: Record<string, Record<string, Bench>>;
}
interface Bench {
  endEquity: number;
  netPnl: number;
  netPct: number;
  maxDrawdownUsdt: number;
  maxDrawdownPct: number;
  fees: number;
  equity: [number, number][];
  cash: number;
}
interface FutAccount {
  id: number;
  name: string;
  label: string;
  sides: string;
  cap: number;
  leverage: number;
  status: string;
  startingCapital: number;
  wallet: number;
  equity: number | null;
  netPnl: number | null;
  free: number;
  position: { side: string; qty: number; entryPrice: number; entryTime: string; margin: number; liqPrice: number; funding: number; entryFee: number; unrealized: number | null } | null;
  fees: number;
  funding: number;
  liquidations: number;
  closed: number;
  longRealized: number;
  shortRealized: number;
  skipped: number;
  eligibleSignals?: number;
  entries?: number;
  skippedMinimum?: number;
  skippedMargin?: number;
  maxDrawdownUsdt?: number;
  maxDrawdownPct?: number;
  lastDecision: { bar_open_time: string; decided_at: string; action: string; reason: string } | null;
  nextDecisionAt: number;
  sizingNow: CapFeas | null;
}
interface PaperResp {
  mode: string;
  mark: { price: number; time: number } | null;
  markAgeMs: number | null;
  nextFundingTime: number | null;
  lastFundingRate: number | null;
  extraSlipBps: number;
  accounts: FutAccount[];
}
interface AccountDetail {
  decisions: { id: string; bar_open_time: string; decided_at: string; target: number; action: string; reason: string }[];
  positions: { id: string; side: string; status: string; qty: number; entry_price: number; entry_time: string; exit_price: number | null; exit_time: string | null; margin: number; liq_price: number; entry_fee: number; exit_fee: number | null; funding: number; price_pnl: number | null; realized_pnl: number | null; exit_reason: string | null }[];
  funding: { funding_time: string; rate: number; mark_price: number; amount: number; position_id: string }[];
}

const SIDES: Record<string, string> = { long_flat: 'long/flat', long_short: 'long/short' };

const px = (n: number | null | undefined) => (n === null || n === undefined ? DASH : n.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
const cls = (n: number | null | undefined) => (n === null || n === undefined ? '' : n < 0 ? 'neg' : n > 0 ? 'pos' : '');

type SubTab = 'overview' | 'paper' | 'calc' | 'backtests';
const SUBTABS: { key: SubTab; label: string }[] = [
  { key: 'overview', label: 'Overview' },
  { key: 'paper', label: 'Paper accounts' },
  { key: 'calc', label: 'Can I trade with…?' },
  { key: 'backtests', label: 'Backtests' },
];

/** Futures research and paper trading, separate from the spot portfolios. Everything is simulated. */
export function FuturesSection() {
  const [tab, setTabState] = useState<SubTab>(() => (localStorage.getItem('futTab') as SubTab) || 'overview');
  const setTab = (t: SubTab) => {
    localStorage.setItem('futTab', t);
    setTabState(t);
  };
  const [capital, setCapitalState] = useState<number>(() => {
    const v = Number(localStorage.getItem('futCapital'));
    return (FUT_CAPITAL_OPTIONS as readonly number[]).includes(v) ? v : DEFAULT_FUT_CAPITAL;
  });
  const setCapital = (v: number) => {
    localStorage.setItem('futCapital', String(v));
    setCapitalState(v);
  };
  return (
    <section className="panel futures">
      <nav className="subtabs" aria-label="Futures views">
        {SUBTABS.map((t) => (
          <button key={t.key} className={t.key === tab ? 'on' : ''} onClick={() => setTab(t.key)}>
            {t.label}
          </button>
        ))}
        {tab !== 'calc' && (
          <span className="capital-pick right">
            <span className="muted small">Starting capital</span>
            <span className="seg" role="radiogroup" aria-label="Starting capital">
              {FUT_CAPITAL_OPTIONS.map((c) => (
                <button key={c} role="radio" aria-checked={c === capital} className={c === capital ? 'on' : ''} onClick={() => setCapital(c)}>
                  {c} USDT
                </button>
              ))}
            </span>
          </span>
        )}
        <span className={`muted small ${tab === 'calc' ? 'right' : ''}`}>simulated only · no real orders</span>
      </nav>
      {tab === 'overview' && <FuturesOverview goto={setTab} capital={capital} />}
      {tab === 'paper' && <FuturesPaper capital={capital} />}
      {tab === 'calc' && (
        <>
          <CapitalCalculator />
          <Feasibility />
        </>
      )}
      {tab === 'backtests' && <FuturesBacktests capital={capital} />}
    </section>
  );
}

/** Header stats for futures mode (replaces the spot book stats). */
export function FuturesHeaderStats() {
  const p = usePoll<PaperResp>('/api/futures/paper', 10_000).data;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const next = p?.accounts.length ? Math.min(...p.accounts.map((a) => a.nextDecisionAt)) : null;
  const cd = (ms: number | null) => {
    if (ms === null) return DASH;
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
  };
  return (
    <div className="header-stats">
      <HStat label="BTCUSDT mark" value={px(p?.mark?.price)} />
      <HStat label="Funding rate (last)" value={p?.lastFundingRate !== null && p?.lastFundingRate !== undefined ? pct(p.lastFundingRate, 4) : DASH} />
      <HStat label="Next funding" value={p?.nextFundingTime ? cd(p.nextFundingTime - now) : DASH} />
      <HStat label="Next decision" value={next ? cd(next - now) : DASH} />
    </div>
  );
}

function HStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
    </div>
  );
}

/** Plain-English landing view: what this is, how the paper accounts are doing, and what the research found. */
function FuturesOverview({ goto, capital }: { goto: (t: SubTab) => void; capital: number }) {
  const paper = usePoll<PaperResp>('/api/futures/paper', 10_000).data;
  const bt = usePoll<FutBtResp>('/api/futures/backtests', 300_000).data;
  const feas = usePoll<FeasResp>('/api/futures/feasibility', 300_000).data;

  const accounts = (paper?.accounts ?? []).filter((a) => a.startingCapital === capital);
  const totalStart = accounts.reduce((a, x) => a + x.startingCapital, 0);
  const totalEq = accounts.reduce((a, x) => a + (x.equity ?? x.wallet), 0);
  const open = accounts.filter((a) => a.position);
  const best = [...accounts].sort((a, b) => (b.netPnl ?? 0) - (a.netPnl ?? 0))[0];

  // Research verdict for THIS starting capital only (same capital in every number, benchmark included).
  const verdict = useMemo(() => {
    if (!bt) return null;
    const mine = scopeRuns(bt.runs, capital, undefined, 'primary');
    if (!mine.length) return { rows: [], shortsHelped: 0, withTrades: 0, bestVal: null, spot: benchFor(bt.benchmarksByCapital, capital, 'validation') };
    const strategies = [...new Map(bt.runs.filter((r) => r.kind === 'primary').map((r) => [r.strategyId, r.label])).entries()];
    const rows = [1, 2].flatMap((c) =>
      strategies.map(([sid, label]) => {
        const g = (period: string, sides: string) => findRun(mine, { capital, period, kind: 'primary', strategyId: sid, sides, cap: c });
        const lfVal = g('validation', 'long_flat');
        const lsVal = g('validation', 'long_short');
        const lsDev = g('dev', 'long_short');
        const shortPnl = lsDev && lsVal ? lsDev.metrics.shortPnl + lsVal.metrics.shortPnl : null;
        return { label, cap: c, lf: lfVal, ls: lsVal, shortPnl, shortTrades: (lsDev?.metrics.shortEntries ?? 0) + (lsVal?.metrics.shortEntries ?? 0) };
      }),
    );
    const val = mine.filter((r) => r.period === 'validation' && !noFeasibleTrades(r));
    const bestVal = [...val].sort((a, b) => b.metrics.netPnl - a.metrics.netPnl)[0] ?? null;
    const withTrades = rows.filter((r) => r.shortTrades > 0);
    return { rows, shortsHelped: withTrades.filter((r) => (r.shortPnl ?? 0) > 0).length, withTrades: withTrades.length, bestVal, spot: benchFor(bt.benchmarksByCapital, capital, 'validation') };
  }, [bt, capital]);
  const cell = (r: FutRun | null) =>
    !r ? <span className="muted">unavailable</span> : noFeasibleTrades(r) ? <span className="muted">No feasible trades ({usd(r.metrics.endEquity)})</span> : <span className={cls(r.metrics.netPnl)}>{signedUsd(r.metrics.netPnl)} → {usd(r.metrics.endEquity)}</span>;
  const capFeas = feas?.byCapital?.[String(capital)] ?? null;

  return (
    <div className="fut-overview">
      <div className="intro">
        <b>What is this?</b> A practice account for Binance <i>futures</i>, the BTCUSDT perpetual contract. Unlike spot, futures let you <b>short</b> (profit when BTC falls) and use{' '}
        <b>leverage</b> (control more BTC than your deposit pays for). You also pay or receive a small <b>funding</b> fee every 8 hours, and with leverage the position can be{' '}
        <b>liquidated</b> (force-closed) if the price moves too far against you. Here, 24 simulated accounts trade two strategies on live prices: 8 each starting with 20, 50 and 90 USDT (pick one above). No real money is involved.
      </div>

      <div className="cards">
        <div className="card">
          <div className="kpi-label">{accounts.length} paper accounts of {capital} USDT, combined</div>
          <div className="kpi-value">{usd(totalEq)} <small>of {usd(totalStart)}</small></div>
          <div className={`kpi-sub ${cls(totalEq - totalStart)}`}>{signedUsd(totalEq - totalStart)} since start</div>
          <button className="link" onClick={() => goto('paper')}>See accounts →</button>
        </div>
        <div className="card">
          <div className="kpi-label">Open positions now</div>
          <div className="kpi-value">{open.length}</div>
          <div className="kpi-sub">{open.length ? open.map((a) => `${a.position!.side.toLowerCase()} in ${a.label ?? a.name}`).join(', ') : 'all accounts are flat (no position)'}</div>
        </div>
        <div className="card">
          <div className="kpi-label">Best paper account</div>
          <div className="kpi-value">{best ? signedUsd(best.netPnl) : DASH}</div>
          <div className="kpi-sub">{best?.name ?? DASH}</div>
        </div>
        <div className="card">
          <div className="kpi-label">Can {capital} USDT trade right now?</div>
          <div className="kpi-value small-val">
            {capFeas
              ? capFeas.map((c) => (
                  <span key={c.cap} className={c.ok ? 'pos' : 'neg'}>
                    {c.cap}×: {c.ok ? 'yes' : 'no'}{' '}
                  </span>
                ))
              : DASH}
          </div>
          <div className="kpi-sub">smallest valid order at mark {feas ? px(feas.markPrice) : DASH}: {capFeas ? `${capFeas[0]?.minQtyForNotional} BTC ≈ ${usd(capFeas[0]?.minOrderNotional)}` : DASH}</div>
          <button className="link" onClick={() => goto('calc')}>Try other amounts →</button>
        </div>
      </div>

      {verdict && (
        <div className="verdict">
          <h3>What the research found for {capital} USDT accounts (past data, July 2024 – June 2025 validation)</h3>
          {verdict.rows.length === 0 ? (
            <p className="muted">Backtest results for {capital} USDT are unavailable (run <code>pnpm futures-backtest</code>).</p>
          ) : (
            <>
              <ul>
                <li>
                  <b>Did shorting help?</b>{' '}
                  {verdict.withTrades === 0 ? (
                    <span className="muted">Not testable: no short could be opened with {capital} USDT under a 1× or 2× cap.</span>
                  ) : (
                    <>
                      {verdict.shortsHelped === 0 ? <span className="neg">No.</span> : `In ${verdict.shortsHelped} of ${verdict.withTrades} cases.`} The short side made money in {verdict.shortsHelped} of {verdict.withTrades} strategy × leverage cases that could
                      trade (development + validation).
                    </>
                  )}
                </li>
                <li>
                  <b>Best futures result:</b>{' '}
                  {verdict.bestVal
                    ? `${verdict.bestVal.label} (${SIDES[verdict.bestVal.sides]}, ${verdict.bestVal.cap}×) turned ${capital} into ${usd(verdict.bestVal.metrics.endEquity)} USDT (${pct(verdict.bestVal.metrics.netPct, 1, true)}), worst drop ${pct(verdict.bestVal.metrics.maxDrawdownPct, 1)}.`
                    : `No feasible trades: no variant could open a position with ${capital} USDT in validation, so every account stayed at ${capital} USDT (0 %).`}
                </li>
                <li>
                  <b>Simply buying BTC</b> with {capital} USDT: {verdict.spot ? `${usd(verdict.spot.endEquity)} USDT (${pct(verdict.spot.netPct, 1, true)}), worst drop ${pct(verdict.spot.maxDrawdownPct, 1)}.` : 'unavailable'}
                </li>
              </ul>
              <table className="data small">
                <thead>
                  <tr>
                    <th>Strategy</th>
                    <th>Leverage cap</th>
                    <th className="num">Long only, validation (net → final)</th>
                    <th className="num">Long + short, validation (net → final)</th>
                    <th className="num">Short side, dev + val</th>
                  </tr>
                </thead>
                <tbody>
                  {verdict.rows.map((r) => (
                    <tr key={`${r.label}${r.cap}`}>
                      <td>{r.label}</td>
                      <td>{r.cap}×</td>
                      <td className="num">{cell(r.lf)}</td>
                      <td className="num">{cell(r.ls)}</td>
                      <td className={`num ${cls(r.shortPnl)}`}>{r.shortPnl === null ? 'unavailable' : r.shortTrades === 0 ? <span className="muted">no shorts opened</span> : signedUsd(r.shortPnl)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
          <p className="muted small">
            Every number above uses {capital} USDT accounts and the {capital} USDT benchmark. Past results do not predict future ones. The July 2025 – November 2026 holdout has not been tested.{' '}
            <button className="link" onClick={() => goto('backtests')}>
              Full backtests →
            </button>
          </p>
        </div>
      )}
    </div>
  );
}

/** "Can I trade with X USDT?" Client-side version of the server's sizing check at the live mark. */
function CapitalCalculator() {
  const f = usePoll<FeasResp>('/api/futures/feasibility', 300_000).data;
  const [capital, setCapital] = useState(() => Number(localStorage.getItem('futCalcCapital')) || 50);
  const set = (v: number) => {
    localStorage.setItem('futCalcCapital', String(v));
    setCapital(v);
  };
  if (!f) return <p className="muted">Loading contract rules…</p>;
  const r = f.rules;
  const price = f.markPrice;
  const dec = Math.max(0, Math.round(-Math.log10(r.stepSize)));
  const minQ = +Math.max(r.minQty, Math.ceil(r.minNotional / price / r.stepSize - 1e-9) * r.stepSize).toFixed(dec);
  const minNotional = minQ * price;
  const levs = [1, 2, 3, 5, 10];
  return (
    <div className="calc">
      <h3>Can I trade with…</h3>
      <div className="calc-input">
        <input type="number" min={1} step={1} value={capital} onChange={(e) => set(Math.max(0, Number(e.target.value)))} /> USDT
        <div className="seg">
          {[20, 30, 50, 90, 200].map((v) => (
            <button key={v} className={v === capital ? 'on' : ''} onClick={() => set(v)}>
              {v}
            </button>
          ))}
        </div>
      </div>
      <p className="small">
        At BTC {px(price)}, Binance's smallest valid order is <b>{minQ} BTC ≈ {usd(minNotional)}</b> of position (step {r.stepSize} BTC, minimum order value {r.minNotional} USDT).
      </p>
      <table className="data small">
        <thead>
          <tr>
            <th>Leverage</th>
            <th>Can you open the smallest order?</th>
            <th className="num">Largest position</th>
            <th className="num">Deposit used</th>
            <th className="num">Fees in + out</th>
            <th className="num">≈ Move that liquidates</th>
          </tr>
        </thead>
        <tbody>
          {levs.map((L) => {
            const fundable = capital / (1 / L + r.takerFeeRate);
            const qty = +(Math.floor(Math.min(L * capital, fundable) / price / r.stepSize + 1e-9) * r.stepSize).toFixed(dec);
            const ok = qty >= minQ;
            const notional = qty * price;
            const margin = notional / L;
            const liqLong = 1 - (1 - 1 / L) / (1 - r.maintMarginRate); // fall that liquidates a long
            const liqShort = (1 + 1 / L) / (1 + r.maintMarginRate) - 1; // rise that liquidates a short
            return (
              <tr key={L}>
                <td>{L}×</td>
                <td className={ok ? 'pos' : 'neg'}>{ok ? `yes, up to ${qty} BTC` : `no, needs ${usd(minNotional / L + minNotional * r.takerFeeRate)}`}</td>
                <td className="num">{ok ? usd(notional) : DASH}</td>
                <td className="num">{ok ? usd(margin) : DASH}</td>
                <td className="num">{ok ? usd(2 * notional * r.takerFeeRate, 3) : DASH}</td>
                <td className="num">{ok ? `long: ${L === 1 ? 'never' : `BTC −${(liqLong * 100).toFixed(0)}%`} · short: BTC +${(liqShort * 100).toFixed(0)}%` : DASH}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="muted small">
        Higher leverage lets a small deposit open the minimum order, but a smaller price move then wipes out the position. In the backtests, 2× already produced drawdowns above 50 %. Fees assume the 0.05 % taker rate; the liquidation estimate uses a {pct(r.maintMarginRate, 1)} maintenance margin (conservative).
      </p>
    </div>
  );
}

function Feasibility() {
  const f = usePoll<FeasResp>('/api/futures/feasibility', 300_000).data;
  if (!f) return <p className="muted">Loading contract rules…</p>;
  const r = f.rules;
  return (
    <>
      <h3>
        Details: what the 90 USDT paper accounts can trade at mark {px(f.markPrice)} <span className="muted small">({f.markTime ? `${time(f.markTime)} UTC` : DASH}; rules fetched {f.snapshotAt ? time(f.snapshotAt) : DASH})</span>
      </h3>
      <div className="table-scroll">
        <table className="data">
          <thead>
            <tr>
              <th>Cap (effective exposure)</th>
              <th className="num">Min valid opening qty</th>
              <th className="num">Min notional</th>
              <th className="num">Step</th>
              <th className="num">Largest qty under cap</th>
              <th className="num">Notional</th>
              <th className="num">Exposure</th>
              <th className="num">Required margin</th>
              <th className="num">Round-trip fees (est.)</th>
              <th className="num">Free collateral after</th>
              <th className="num">Liq. price long / short</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            {f.caps.map((c) => (
              <tr key={c.cap}>
                <td>
                  {c.cap}× <span className="muted small">(isolated, leverage {c.leverage})</span>
                </td>
                <td className="num">
                  {c.minQtyForNotional} BTC <span className="muted small">= {usd(c.minOrderNotional)} USDT</span>
                </td>
                <td className="num">{usd(c.minNotional, 0)} USDT</td>
                <td className="num">{r.stepSize} BTC <span className="muted small">= {usd(r.stepSize * f.markPrice)} USDT</span></td>
                <td className="num">{c.ok ? `${c.qty} BTC` : '0'}</td>
                <td className="num">{c.ok ? `${usd(c.notional)} USDT` : DASH}</td>
                <td className="num">{c.ok ? pct(c.exposure, 1) : DASH}</td>
                <td className="num">{c.ok ? `${usd(c.margin)} USDT` : `${usd(c.minOrderMargin)} needed`}</td>
                <td className="num">{c.ok ? `${usd(c.roundTripFee, 4)} USDT` : DASH}</td>
                <td className="num">{c.ok ? `${usd(c.freeAfter)} USDT` : DASH}</td>
                <td className="num">{c.ok ? `${c.liqLong ? px(c.liqLong) : 'none'} / ${px(c.liqShort)}` : DASH}</td>
                <td style={{ minWidth: 360 }}>{c.ok ? <span className="pos">feasible</span> : <span className="neg">skipped: {c.reason}</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="muted small notes">
        {f.notes.map((n) => (
          <li key={n}>{n}</li>
        ))}
        <li>
          Taker fee {pct(r.takerFeeRate, 2)} per side and maintenance margin {pct(r.maintMarginRate, 1)} are <b>assumptions</b>: {r.source.takerFeeRate} {r.source.maintMarginRate}
        </li>
        <li>{r.source.history}</li>
      </ul>
    </>
  );
}

function FuturesBacktests({ capital }: { capital: number }) {
  const d = usePoll<FutBtResp>('/api/futures/backtests', 300_000).data;
  const [period, setPeriod] = useState('dev');
  const [cap, setCap] = useState(1);
  // Everything below is scoped to ONE starting capital: rows, stress, benchmarks, chart and the shorts comparison.
  const all = useMemo(() => scopeRuns(d?.runs ?? [], capital), [d, capital]);
  const runs = useMemo(() => scopeRuns(all, capital, period, 'primary'), [all, capital, period]);
  const bench = benchFor(d?.benchmarksByCapital, capital, period);
  const strategies = useMemo(() => [...new Map((d?.runs ?? []).filter((r) => r.kind === 'primary').map((r) => [r.strategyId, r.label])).entries()], [d]);
  const curves: EquitySeries[] = useMemo(() => {
    const out: EquitySeries[] = runs
      .filter((r) => r.cap === cap && r.equity)
      .map((r, i) => ({ id: `${r.strategyId}-${r.sides}`, label: `${r.label} · ${SIDES[r.sides]}`, color: SERIES[(i * 2 + (r.sides === 'long_short' ? 1 : 0)) % SERIES.length], dashed: r.sides === 'long_flat', points: r.equity!.map(([t, v]) => ({ t, v })) }));
    if (bench) out.push({ id: 'spot', label: `Spot BTC buy & hold (${capital} USDT)`, color: '#8a8f98', dashed: true, points: bench.equity.map(([t, v]) => ({ t, v })) });
    return out;
  }, [runs, cap, bench, capital]);
  if (!d) return <p className="muted">Loading futures backtests…</p>;
  if (!d.runs.length) return <p className="muted">No futures backtests stored yet (run <code>pnpm futures-backtest</code>).</p>;
  const per = d.periods.find((p) => p.key === period);
  const get = (p: string, k: string, sid: string, c: number, sides: string) => findRun(all, { capital, period: p, kind: k, strategyId: sid, sides, cap: c });
  const rejected = (r: FutRun) => {
    const other = get(r.period === 'dev' ? 'validation' : 'dev', 'primary', r.strategyId, r.cap, r.sides);
    const why: string[] = [];
    for (const x of [r, other].filter(Boolean) as FutRun[]) {
      if (noFeasibleTrades(x)) why.push(`no feasible trades in ${x.period}`);
      else if (x.metrics.netPnl <= 0) why.push(`net ≤ 0 in ${x.period}`);
      if (x.metrics.maxDrawdownPct >= 0.5) why.push(`drawdown ≥ 50% in ${x.period}`);
      if (x.metrics.liquidations > 0 && x.cap === 1) why.push(`liquidated in ${x.period}`);
    }
    return why;
  };
  const unavailableRow = (key: string, label: React.ReactNode) => (
    <tr key={key}>
      <td>{label}</td>
      <td colSpan={14} className="muted">unavailable: no stored result for {capital} USDT</td>
    </tr>
  );
  return (
    <>
      <div className="panel-head small">
        <h3 style={{ margin: 0 }}>
          <span className="label-kind bt">BACKTEST</span> What {capital} USDT became (independent {capital} USDT accounts, same dates, costs and cap)
        </h3>
        <div className="seg" role="tablist" aria-label="Futures backtest period">
          {d.periods.map((p) => (
            <button key={p.key} className={p.key === period ? 'on' : ''} disabled={p.status === 'reserved'} title={p.status === 'reserved' ? 'Reserved holdout; not run.' : undefined} onClick={() => setPeriod(p.key)}>
              {p.key === 'dev' ? 'Development' : p.key === 'validation' ? 'Validation' : 'Holdout (reserved)'}
            </button>
          ))}
        </div>
      </div>
      {per && (
        <p className="muted small">
          {new Date(per.start).toISOString().slice(0, 10)} → {new Date(per.end).toISOString().slice(0, 10)} UTC · start {capital} USDT · leverage = cap, never raised to fit an order · signals on perp hourly closes · fills at the next perp open + 31 s ± {d.costModel?.slipBps ?? 3} bps · taker {pct(d.costModel?.takerFeeRate ?? 0.0005, 2)}/side · funding at each actual settlement · liquidation on the hour&apos;s adverse mark extreme
        </p>
      )}
      <div className="table-scroll">
        <table className="data">
          <thead>
            <tr>
              <th>Strategy · sides · cap</th>
              <th className="num">Final equity</th>
              <th className="num">Net P&amp;L</th>
              <th className="num">Net %</th>
              <th className="num">Max DD</th>
              <th className="num">Long P&amp;L</th>
              <th className="num">Short P&amp;L</th>
              <th className="num">Fees</th>
              <th className="num">Net funding</th>
              <th className="num">Liq.</th>
              <th className="num" title="Entry signals the strategy produced while flat or wanting the other side. An hourly strategy re-tries a skipped signal every hour while it lasts.">Eligible signals</th>
              <th className="num">Entries</th>
              <th className="num" title="Skipped because the smallest valid Binance order is larger than the exposure cap allows (exchange minimum) / it fits the cap but free collateral cannot pay margin + fee (insufficient margin)">Skipped: minimum / margin</th>
              <th className="num">At 2× slippage</th>
              <th>Verdict</th>
            </tr>
          </thead>
          <tbody>
            {[1, 2].flatMap((c) =>
              strategies.flatMap(([sid, label]) =>
                (['long_flat', 'long_short'] as const).map((sides) => {
                  const r = get(period, 'primary', sid, c, sides);
                  if (!r) return unavailableRow(`${sid}-${c}-${sides}`, `${label} · ${SIDES[sides]} · ${c}×`);
                  const m = r.metrics;
                  const s2 = get(period, 'stress', sid, c, sides);
                  const rej = rejected(r);
                  const none = noFeasibleTrades(r);
                  return (
                    <tr key={`${sid}-${c}-${sides}`} className={c === 2 ? 'row-sens' : ''}>
                      <td>
                        {r.label} · <b>{SIDES[sides]}</b> · {c}×{none && <span className="tag-warn"> No feasible trades</span>}
                        {m.openAtEnd && <div className="muted small">open at end: {m.openAtEnd.side.toLowerCase()} {m.openAtEnd.qty} BTC, unrealized {signedUsd(m.openAtEnd.unrealized)} (in equity)</div>}
                      </td>
                      <td className="num">{usd(m.endEquity)}</td>
                      <td className={`num ${cls(m.netPnl)}`}>{signedUsd(m.netPnl)}</td>
                      <td className={`num ${cls(m.netPnl)}`}>{pct(m.netPct, 1, true)}</td>
                      <td className="num">
                        {usd(m.maxDrawdownUsdt)} <span className="muted small">({pct(m.maxDrawdownPct, 1)})</span>
                      </td>
                      <td className={`num ${cls(m.longPnl)}`}>{none ? DASH : signedUsd(m.longPnl)}</td>
                      <td className={`num ${cls(m.shortPnl)}`}>{sides === 'long_flat' || none ? DASH : signedUsd(m.shortPnl)}</td>
                      <td className="num">{usd(m.fees)}</td>
                      <td className={`num ${cls(m.netFunding)}`}>{signedUsd(m.netFunding)}</td>
                      <td className="num">{m.liquidations}</td>
                      <td className="num">{m.entryAttempts}</td>
                      <td className="num">
                        {m.entries} <span className="muted small">({m.longEntries}L/{m.shortEntries}S)</span>
                      </td>
                      <td className="num" title={r.skipExamples.map((x) => `${time(x.time)} ${x.side}: ${x.reason}`).join('\n')}>
                        {m.skippedMinimum ?? DASH} / {m.skippedMargin ?? DASH}
                      </td>
                      <td className={`num ${cls(s2?.metrics.netPnl)}`}>{s2 ? signedUsd(s2.metrics.netPnl) : 'unavailable'}</td>
                      <td className="small">{rej.length ? <span className="neg">rejected: {[...new Set(rej)].join(', ')}</span> : <span className="pos">passes §13.4</span>}</td>
                    </tr>
                  );
                }),
              ),
            )}
            {bench ? (
              <>
                <tr className="bench">
                  <td>Spot BTC buy &amp; hold, {capital} USDT (one taker buy, 10 bps + 3 bps)</td>
                  <td className="num">{usd(bench.endEquity)}</td>
                  <td className={`num ${cls(bench.netPnl)}`}>{signedUsd(bench.netPnl)}</td>
                  <td className={`num ${cls(bench.netPnl)}`}>{pct(bench.netPct, 1, true)}</td>
                  <td className="num">
                    {usd(bench.maxDrawdownUsdt)} <span className="muted small">({pct(bench.maxDrawdownPct, 1)})</span>
                  </td>
                  <td className="num">{signedUsd(bench.netPnl)}</td>
                  <td className="num">{DASH}</td>
                  <td className="num">{usd(bench.fees)}</td>
                  <td className="num">{DASH}</td>
                  <td className="num">0</td>
                  <td className="num">1</td>
                  <td className="num">1</td>
                  <td className="num">0 / 0</td>
                  <td className="num">{DASH}</td>
                  <td />
                </tr>
              </>
            ) : (
              <tr className="bench">
                <td>Spot BTC buy &amp; hold, {capital} USDT</td>
                <td colSpan={14} className="muted">unavailable</td>
              </tr>
            )}
            <tr className="bench">
              <td>Cash ({capital} USDT)</td>
              <td className="num">{usd(capital)}</td>
              <td className="num">{signedUsd(0)}</td>
              <td className="num">{pct(0, 1, true)}</td>
              <td className="num">0.00 (0.0%)</td>
              <td colSpan={10} />
            </tr>
          </tbody>
        </table>
      </div>

      <h3>Did shorts help at {capital} USDT? (long/short − long/flat, same strategy, cap and dates)</h3>
      <div className="table-scroll">
        <table className="data small">
          <thead>
            <tr>
              <th>Strategy · cap</th>
              <th className="num">Dev</th>
              <th className="num">Validation</th>
              <th className="num">Short-side P&amp;L, dev + val</th>
              <th className="num">At 2× slippage (dev / val)</th>
              <th>Answer (§13.4)</th>
            </tr>
          </thead>
          <tbody>
            {[1, 2].flatMap((c) =>
              strategies.map(([sid, lbl]) => {
                const m = (p: string, k: string, sides: string) => get(p, k, sid, c, sides)?.metrics ?? null;
                const diff = (p: string, k: string) => {
                  const a = m(p, k, 'long_short');
                  const b = m(p, k, 'long_flat');
                  return a && b ? a.netPnl - b.netPnl : null;
                };
                const dv = diff('dev', 'primary');
                const vl = diff('validation', 'primary');
                const lsDev = m('dev', 'primary', 'long_short');
                const lsVal = m('validation', 'primary', 'long_short');
                const short = lsDev && lsVal ? lsDev.shortPnl + lsVal.shortPnl : null;
                const anyTrades = !!lsDev && !!lsVal && lsDev.entries + lsVal.entries > 0;
                const sd = diff('dev', 'stress');
                const sv = diff('validation', 'stress');
                const helps = dv !== null && vl !== null && short !== null && dv > 0 && vl > 0 && short > 0 && (sd ?? 0) > 0 && (sv ?? 0) > 0;
                return (
                  <tr key={`${sid}-${c}`}>
                    <td>
                      {lbl} · {c}×
                    </td>
                    <td className={`num ${cls(dv)}`}>{dv === null ? 'unavailable' : signedUsd(dv)}</td>
                    <td className={`num ${cls(vl)}`}>{vl === null ? 'unavailable' : signedUsd(vl)}</td>
                    <td className={`num ${cls(short)}`}>{short === null ? 'unavailable' : signedUsd(short)}</td>
                    <td className="num">
                      {signedUsd(sd)} / {signedUsd(sv)}
                    </td>
                    <td>{dv === null || vl === null ? <span className="muted">unavailable</span> : !anyTrades ? <span className="muted">no feasible trades</span> : helps ? <span className="pos">yes</span> : <span className="neg">no</span>}</td>
                  </tr>
                );
              }),
            )}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        Long/short minus long/flat also contains a sizing effect: with small accounts one 0.001 BTC step is a large share of equity, so different equity paths buy different whole steps. The short-side P&amp;L column isolates what the short trades themselves earned.
      </p>

      <div className="panel-head small">
        <h3 style={{ margin: 0 }}>
          Equity of {capital} USDT accounts, {per?.key === 'dev' ? 'development' : 'validation'} period
        </h3>
        <div className="seg" role="group" aria-label="Cap">
          {[1, 2].map((c) => (
            <button key={c} className={c === cap ? 'on' : ''} onClick={() => setCap(c)}>
              {c}× cap
            </button>
          ))}
        </div>
      </div>
      <LinesChart series={curves} height={240} />
    </>
  );
}

function FuturesPaper({ capital }: { capital: number }) {
  const p = usePoll<PaperResp>('/api/futures/paper', 10_000).data;
  const [sel, setSel] = useState<number | null>(null);
  if (!p) return <p className="muted">Loading paper accounts…</p>;
  const accounts = p.accounts.filter((a) => a.startingCapital === capital);
  const selId = (sel !== null && accounts.some((a) => a.id === sel) ? sel : null) ?? accounts[0]?.id ?? null;
  return (
    <>
      <div className="panel-head small">
        <h3 style={{ margin: 0 }}>
          <span className="label-kind paper">PAPER</span> Forward accounts, {capital} USDT each
        </h3>
        <span className="muted small">
          mark {px(p.mark?.price)} ({ago(p.markAgeMs)}) · next funding {p.nextFundingTime ? time(p.nextFundingTime) : DASH} at last rate {p.lastFundingRate !== null ? pct(p.lastFundingRate, 4) : DASH} · fills walk the live USDⓈ-M book + {p.extraSlipBps} bp
        </span>
      </div>
      <p className="muted small" style={{ marginTop: 0 }}>
        Each row is a separate simulated {capital} USDT account; leverage equals the cap and is never raised to make an order fit. <b>Flat</b> = no position. A red <b>skip</b> means the next order would be too small for Binance's rules or can't be funded, so it is not placed. Click a row to see its trades and funding below.
      </p>
      <div className="table-scroll">
        <table className="data">
          <thead>
            <tr>
              <th>Account</th>
              <th className="num">Equity</th>
              <th className="num">Net P&amp;L</th>
              <th>Position</th>
              <th className="num">Unrealized</th>
              <th className="num">Liq. price</th>
              <th className="num">Free collateral</th>
              <th className="num">Long / short realized</th>
              <th className="num">Fees</th>
              <th className="num">Funding</th>
              <th className="num">Liq.</th>
              <th className="num" title="Entry signals since the account started">Eligible signals</th>
              <th className="num">Entries</th>
              <th className="num" title="exchange minimum / insufficient margin">Skipped: min / margin</th>
              <th className="num">Worst drawdown</th>
              <th>Next order if signalled now</th>
              <th>Last decision</th>
            </tr>
          </thead>
          <tbody>
            {accounts.length === 0 && (
              <tr>
                <td colSpan={18} className="muted">
                  No {capital} USDT paper accounts yet (they are created when the server starts).
                </td>
              </tr>
            )}
            {accounts.map((a) => (
              <tr key={a.id} className={a.id === selId ? 'row-new' : ''} onClick={() => setSel(a.id)} style={{ cursor: 'pointer' }}>
                <td style={{ minWidth: 210 }}>{a.name}</td>
                <td className="num">{usd(a.equity)}</td>
                <td className={`num ${cls(a.netPnl)}`}>{signedUsd(a.netPnl)}</td>
                <td>{a.position ? `${a.position.side.toLowerCase()} ${a.position.qty} BTC @ ${px(a.position.entryPrice)}` : <span className="muted">flat</span>}</td>
                <td className={`num ${cls(a.position?.unrealized)}`}>{a.position ? signedUsd(a.position.unrealized) : DASH}</td>
                <td className="num">{a.position ? (a.position.liqPrice > 0 ? px(a.position.liqPrice) : 'none') : DASH}</td>
                <td className="num">{usd(a.free)}</td>
                <td className="num">
                  {signedUsd(a.longRealized)} / {signedUsd(a.shortRealized)}
                </td>
                <td className="num">{usd(a.fees, 4)}</td>
                <td className={`num ${cls(a.funding)}`}>{signedUsd(a.funding, 4)}</td>
                <td className="num">{a.liquidations}</td>
                <td className="num">{a.eligibleSignals ?? DASH}</td>
                <td className="num">{a.entries ?? DASH}</td>
                <td className="num">
                  {a.skippedMinimum ?? DASH} / {a.skippedMargin ?? DASH}
                </td>
                <td className="num">
                  {usd(a.maxDrawdownUsdt ?? null)} <span className="muted small">({pct(a.maxDrawdownPct ?? null, 1)})</span>
                </td>
                <td className="small" style={{ minWidth: 280 }}>{a.position ? 'close (reduce-only) on target change' : a.sizingNow ? (a.sizingNow.ok ? `${a.sizingNow.qty} BTC, margin ${usd(a.sizingNow.margin)}` : <span className="neg">skip: {a.sizingNow.reason}</span>) : DASH}</td>
                <td className="small">{a.lastDecision ? `${time(a.lastDecision.bar_open_time)} ${a.lastDecision.action}` : <span className="muted">first decision {time(a.nextDecisionAt)}</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {selId !== null && <AccountDetailView id={selId} name={accounts.find((a) => a.id === selId)?.name ?? ''} />}
    </>
  );
}

function AccountDetailView({ id, name }: { id: number; name: string }) {
  const d = usePoll<AccountDetail>(`/api/futures/accounts/${id}`, 15_000).data;
  if (!d) return null;
  return (
    <div className="grid-2">
      <div>
        <h3>{name}: positions</h3>
        {d.positions.length === 0 ? (
          <p className="muted">No positions yet.</p>
        ) : (
          <table className="data small">
            <thead>
              <tr>
                <th>Side</th>
                <th className="num">Qty</th>
                <th className="num">Entry → exit</th>
                <th className="num">Margin</th>
                <th className="num">Fees</th>
                <th className="num">Funding</th>
                <th className="num">Realized</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {d.positions.map((x) => (
                <tr key={x.id}>
                  <td>{x.side}</td>
                  <td className="num">{x.qty}</td>
                  <td className="num">
                    {px(x.entry_price)} → {x.exit_price ? px(x.exit_price) : 'open'}
                  </td>
                  <td className="num">{usd(x.margin)}</td>
                  <td className="num">{usd(x.entry_fee + (x.exit_fee ?? 0), 4)}</td>
                  <td className={`num ${cls(x.funding)}`}>{signedUsd(x.funding, 4)}</td>
                  <td className={`num ${cls(x.realized_pnl)}`}>{x.realized_pnl === null ? DASH : signedUsd(x.realized_pnl, 4)}</td>
                  <td className="small">{x.status}{x.exit_reason && x.exit_reason !== 'signal' ? `: ${x.exit_reason}` : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div>
        <h3>Decisions</h3>
        {d.decisions.length === 0 ? (
          <p className="muted">No decisions yet: F1 decides at each 00:00 UTC close, F2 every hour.</p>
        ) : (
          <ul className="fut-decisions">
            {d.decisions.slice(0, 12).map((x) => (
              <li key={x.id}>
                <b>{x.action}</b> <span className="muted small">bar {time(x.bar_open_time)}</span>
                <div className="small">{x.reason}</div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}


