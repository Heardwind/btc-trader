import { useCallback, useEffect, useMemo, useState } from 'react';
import { Condition, Decision, Overview, PortfolioSummary, SystemEvent, usePoll } from './api';
import { CandleChart, Candle, EquitySeries, FillMarker, LinesChart } from './charts';
import { ACTION_META, ago, btc, countdown, DASH, fmtCondValue, pct, seriesColor, signedUsd, time, usd } from './format';

export function App() {
  const ov = usePoll<Overview>('/api/overview', 5_000);
  const [selected, setSelected] = useState<number | null>(null);
  const portfolios = ov.data?.portfolios ?? [];
  const pid = selected ?? portfolios.find((p) => p.status === 'active' && p.role !== 'baseline')?.id ?? portfolios[0]?.id ?? null;
  const p = portfolios.find((x) => x.id === pid) ?? null;

  return (
    <div className="page">
      <Header ov={ov.data} apiError={ov.error} apiAt={ov.at} />
      {portfolios.length > 0 && (
        <nav className="tabs" aria-label="Portfolio">
          {portfolios.map((x) => (
            <button key={x.id} className={x.id === pid ? 'tab active' : 'tab'} onClick={() => setSelected(x.id)}>
              <i className="dot" style={{ background: seriesColor(x.id) }} />
              {x.name}
              <span className={`status s-${x.status}`}>{x.status}</span>
              <span className={x.netPnl !== null && x.netPnl < 0 ? 'neg' : 'pos'}>{pct(x.netPnlPct, 2, true)}</span>
            </button>
          ))}
        </nav>
      )}
      {!ov.data && !ov.error && <div className="panel">Loading…</div>}
      {p && (
        <>
          <PortfolioOverview p={p} />
          <div className="grid-2">
            <StrategyState portfolioId={p.id} />
            <ActivityFeed portfolioId={p.id} />
          </div>
          <BtcChart portfolioId={p.id} />
          <Comparison ov={ov.data!} />
        </>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ header

function Header({ ov, apiError, apiAt }: { ov: Overview | null; apiError: string | null; apiAt: number | null }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const m = ov?.market;
  const bookAge = m?.bookTs ? now - m.bookTs : null;
  const staleFeeds = m?.feeds.filter((f) => f.stale) ?? [];
  return (
    <header className="header">
      <div className="brand">
        <span className={`mode mode-${(ov?.mode ?? 'PAPER').toLowerCase()}`}>{ov?.mode ?? 'PAPER'}</span>
        <h1>BTC/USDT research bot</h1>
        <span className="muted">Binance spot · long/flat · hourly decisions · simulated fills on live data</span>
      </div>
      <div className="header-stats">
        <Stat label="BTC/USDT mid" value={usd(m?.mid ?? null)} stale={!!m?.bookStale} />
        <Stat label="Spread" value={m?.spreadBps !== null && m?.spreadBps !== undefined ? `${m.spreadBps.toFixed(3)} bps` : DASH} stale={!!m?.bookStale} />
        <Stat label="Last market data" value={ago(bookAge)} stale={!!m?.bookStale} warn={m?.bookStale ? 'STALE' : undefined} />
        <Stat label="Next decision" value={ov ? countdown(ov.engine.nextDecisionAt - now) : DASH} />
        {ov?.risk.emergencyStop && <span className="badge critical">⛔ Emergency stop ON</span>}
      </div>
      {(apiError || staleFeeds.length > 0) && (
        <div className="alert">
          ⚠ {apiError ? `Dashboard cannot reach the API (${apiError}); showing data from ${ago(apiAt ? now - apiAt : null)}.` : ''}
          {staleFeeds.length > 0 && ` Stale feeds: ${staleFeeds.map((f) => `${f.key}${f.error ? ` (${f.error})` : ''}`).join(', ')}.`}
        </div>
      )}
    </header>
  );
}

function Stat({ label, value, stale, warn }: { label: string; value: string; stale?: boolean; warn?: string }) {
  return (
    <div className={stale ? 'stat stale' : 'stat'}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">
        {value} {warn && <span className="badge serious">⚠ {warn}</span>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ 1. portfolio overview

function PortfolioOverview({ p }: { p: PortfolioSummary }) {
  const [range, setRange] = useState<'1d' | '7d' | 'all'>('all');
  const eq = usePoll<{ points: { ts: number; equity: number; benchmark: number | null }[] }>(`/api/portfolios/${p.id}/equity?range=${range}`, 30_000);
  const series: EquitySeries[] = useMemo(() => {
    const pts = eq.data?.points ?? [];
    return [
      { id: 'eq', label: `${p.name} (forward paper)`, color: seriesColor(p.id), points: pts.map((x) => ({ t: x.ts, v: x.equity })) },
      { id: 'bh', label: 'BTC buy & hold, same capital', color: '#9c9c9c', dashed: true, points: pts.filter((x) => x.benchmark !== null).map((x) => ({ t: x.ts, v: x.benchmark! })) },
    ];
  }, [eq.data, p.id, p.name]);
  const stale = p.markStale;

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>How much is the account worth?</h2>
        <span className="muted">
          {p.strategyName} v{p.version} · started {time(p.startedAt)} · valued at Binance mid {stale && <span className="badge serious">⚠ mark price stale</span>}
        </span>
      </div>
      <div className="kpis">
        <div className="kpi hero">
          <div className="kpi-label">Total equity</div>
          <div className="kpi-value">{usd(p.equity)} <small>USDT</small></div>
          <div className={p.netPnl !== null && p.netPnl < 0 ? 'kpi-sub neg' : 'kpi-sub pos'}>
            {signedUsd(p.netPnl)} USDT · {pct(p.netPnlPct, 2, true)} since start
          </div>
        </div>
        <Kpi label="Starting capital" value={`${usd(p.startingCapital)} USDT`} />
        <Kpi label="Available USDT" value={usd(p.usdt)} />
        <Kpi label="BTC held" value={btc(p.btc)} sub={`${usd(p.btcValue)} USDT`} />
        <Kpi label="Exposure to BTC" value={pct(p.exposure, 1)} sub={`limit ${pct(1, 0)}`} />
        <Kpi label="Drawdown" value={pct(p.currentDrawdown, 2)} sub={`max ${pct(p.maxDrawdown, 2)}`} />
        <Kpi label="Fees paid" value={`${usd(p.fees)} USDT`} sub={`${p.closedTrades} closed trade(s)`} />
      </div>
      <div className="panel-head small">
        <h3>Equity vs BTC buy &amp; hold</h3>
        <div className="seg" role="group" aria-label="Range">
          {(['1d', '7d', 'all'] as const).map((r) => (
            <button key={r} className={r === range ? 'on' : ''} onClick={() => setRange(r)}>
              {r === 'all' ? 'Since inception' : r.toUpperCase()}
            </button>
          ))}
        </div>
      </div>
      <LinesChart series={series} height={240} empty="Collecting equity snapshots (one per minute)…" />
    </section>
  );
}

function Kpi({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="kpi">
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
      {sub && <div className="kpi-sub">{sub}</div>}
    </div>
  );
}

// ------------------------------------------------------------------ 4. current strategy state

interface StateResp {
  portfolio: { name: string; strategyName: string; description: string; status: string };
  lastDecision: (Decision & { conditions: Condition[] }) | null;
  provisional: { action: string; reason: string; conditions: Condition[]; asOf: number | null } | null;
  position: { qty: number; entryPrice: number; entryTime: number; stopPrice: number | null; markPrice: number; costUsdt: number; unrealizedPnl: number; unrealizedPnlPct: number; liquidationValue: number | null } | null;
  nextDecisionAt: number;
}

function StrategyState({ portfolioId }: { portfolioId: number }) {
  const st = usePoll<StateResp>(`/api/portfolios/${portfolioId}/state`, 10_000);
  const s = st.data;
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>What is the bot doing?</h2>
        {s && <span className="muted">{s.portfolio.description}</span>}
      </div>
      {!s && <div className="muted">Loading…</div>}
      {s?.position && (
        <div className="position">
          <div className="position-title">Holding BTC</div>
          <div className="pos-grid">
            <span>Size</span><b>{btc(s.position.qty)} BTC</b>
            <span>Entry price</span><b>{usd(s.position.entryPrice)}</b>
            <span>Mark (mid)</span><b>{usd(s.position.markPrice)}</b>
            <span>Unrealized P&amp;L</span>
            <b className={s.position.unrealizedPnl < 0 ? 'neg' : 'pos'}>{signedUsd(s.position.unrealizedPnl)} ({pct(s.position.unrealizedPnlPct, 2, true)})</b>
            <span>Value if sold now</span><b>{usd(s.position.liquidationValue)} <small className="muted">at bid, after fee</small></b>
            <span>Stop</span><b>{usd(s.position.stopPrice)}</b>
          </div>
        </div>
      )}
      {s?.provisional && (
        <>
          <h3>
            If this hour closed now: <ActionTag action={s.provisional.action} />
          </h3>
          <p className="reason">{s.provisional.reason}</p>
          <ConditionList conditions={s.provisional.conditions} />
          <p className="muted small">
            Provisional — uses the forming hourly bar at the live mid. The bot only acts on closed bars; next decision in {countdown(s.nextDecisionAt - Date.now())}.
          </p>
        </>
      )}
      {s && !s.provisional && <p className="muted">Provisional state unavailable (forming bar not received yet).</p>}
      {s?.lastDecision && (
        <details className="last-decision">
          <summary>
            Last decision ({time(s.lastDecision.bar_open_time)} bar): <ActionTag action={s.lastDecision.action} />
          </summary>
          <p className="reason">{s.lastDecision.reason}</p>
          <ConditionList conditions={s.lastDecision.conditions} />
        </details>
      )}
    </section>
  );
}

function ConditionList({ conditions }: { conditions: Condition[] }) {
  if (!conditions.length) return null;
  return (
    <table className="conds">
      <thead>
        <tr>
          <th></th>
          <th>Condition</th>
          <th className="num">Current</th>
          <th className="num">Threshold</th>
        </tr>
      </thead>
      <tbody>
        {conditions.map((c) => (
          <tr key={c.key}>
            <td>{c.met === null ? <span className="c-unk" title="input unavailable">?</span> : c.met ? <span className="c-yes">✓</span> : <span className="c-no">✗</span>}</td>
            <td>
              {c.label} <span className="muted small">({c.role === 'filter' ? 'filter' : c.role})</span>
            </td>
            <td className="num">{fmtCondValue(c.value, c.unit)}</td>
            <td className="num">
              {c.op !== 'info' ? c.op : ''} {fmtCondValue(c.threshold, c.unit)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ActionTag({ action }: { action: string }) {
  const m = ACTION_META[action] ?? { label: action, icon: '•', cls: 'a-neutral' };
  return (
    <span className={`tag ${m.cls}`}>
      <span aria-hidden>{m.icon}</span> {m.label}
    </span>
  );
}

// ------------------------------------------------------------------ activity feed

const FILTERS: Record<string, string[] | null> = {
  All: null,
  Trades: ['BUY', 'SELL'],
  'Skipped / blocked': ['SKIP', 'BLOCKED', 'MISSED'],
  'No-ops': ['HOLD', 'STAY_CASH'],
};

function ActivityFeed({ portfolioId }: { portfolioId: number }) {
  const [scope, setScope] = useState<'this' | 'all'>('this');
  const [filter, setFilter] = useState('All');
  const feed = usePoll<{ decisions: Decision[]; events: SystemEvent[] }>(`/api/feed?limit=150${scope === 'this' ? `&portfolioId=${portfolioId}` : ''}`, 10_000);
  const items = useMemo(() => {
    const f = FILTERS[filter];
    const ds = (feed.data?.decisions ?? []).filter((d) => !f || f.includes(d.action)).map((d) => ({ kind: 'd' as const, t: new Date(d.decided_at).getTime(), d }));
    const es = filter === 'All' ? (feed.data?.events ?? []).map((e) => ({ kind: 'e' as const, t: new Date(e.ts).getTime(), e })) : [];
    return [...ds, ...es].sort((a, b) => b.t - a.t).slice(0, 150);
  }, [feed.data, filter]);

  return (
    <section className="panel feed-panel">
      <div className="panel-head">
        <h2>Why did it decide that?</h2>
        <div className="seg">
          <button className={scope === 'this' ? 'on' : ''} onClick={() => setScope('this')}>This portfolio</button>
          <button className={scope === 'all' ? 'on' : ''} onClick={() => setScope('all')}>All</button>
        </div>
      </div>
      <div className="seg chips">
        {Object.keys(FILTERS).map((k) => (
          <button key={k} className={k === filter ? 'on' : ''} onClick={() => setFilter(k)}>{k}</button>
        ))}
      </div>
      <ol className="feed">
        {items.length === 0 && <li className="muted">No decisions yet. The first one is made ~30s after the next hourly close.</li>}
        {items.map((it) =>
          it.kind === 'd' ? (
            <li key={`d${it.d.id}`} className="feed-item">
              <div className="feed-top">
                <ActionTag action={it.d.action} />
                {scope === 'all' && (
                  <span className="muted small">
                    <i className="dot" style={{ background: seriesColor(it.d.portfolio_id) }} /> {it.d.portfolio}
                  </span>
                )}
                <span className="muted small right">bar {time(it.d.bar_open_time)} · decided {time(it.d.decided_at)}</span>
              </div>
              <div className="reason">{it.d.reason}</div>
              {it.d.order_status && (
                <div className="small">
                  Order <b>{it.d.order_status}</b>
                  {it.d.price !== null
                    ? ` · simulated fill ${btc(it.d.qty)} BTC @ ${usd(it.d.price)} · fee ${it.d.fee_asset === 'BTC' ? `${it.d.fee?.toFixed(8)} BTC` : `${usd(it.d.fee)} USDT`} (${usd(it.d.fee_usdt)} USDT) · slippage ${it.d.slippage_bps?.toFixed(2)} bps · latency ${it.d.latency_ms} ms`
                    : it.d.status_reason ? ` · ${it.d.status_reason}` : ''}
                </div>
              )}
            </li>
          ) : (
            <li key={`e${it.e.id}`} className={`feed-item sys lvl-${it.e.level}`}>
              <div className="feed-top">
                <span className="tag a-sys">⚙ {it.e.kind}</span>
                <span className="muted small right">{time(it.e.ts)}</span>
              </div>
              <div className="reason">{it.e.message}</div>
            </li>
          ),
        )}
      </ol>
    </section>
  );
}

// ------------------------------------------------------------------ 2. BTC chart

type FillRow = FillMarker & { qty: number; fee: number; fee_asset: string; fee_usdt: number; reason: string; decided_at: string; strategy_id: string; slippage_bps: number; latency_ms: number; ref_bid: number; ref_ask: number; model: string };

function BtcChart({ portfolioId }: { portfolioId: number }) {
  const candles = usePoll<Candle[]>('/api/candles?hours=336', 15_000);
  const fills = usePoll<FillRow[]>(`/api/portfolios/${portfolioId}/fills`, 15_000);
  const [sel, setSel] = useState<string | null>(null);
  const onSelect = useCallback((id: string | null) => setSel(id), []);
  const f = fills.data?.find((x) => x.id === sel) ?? null;
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>BTC/USDT · 1h (Binance)</h2>
        <span className="muted">Markers = simulated fills for this portfolio at the modeled fill price. Click a marked candle for details.</span>
      </div>
      <div className="chart-row">
        <div className="chart-main">
          <CandleChart candles={candles.data ?? []} fills={fills.data ?? []} onSelect={onSelect} />
        </div>
        <aside className="fill-detail">
          {!f && <p className="muted">{fills.data?.length ? 'Select a ▲/▼ marker.' : 'No simulated fills yet for this portfolio.'}</p>}
          {f && (
            <>
              <h3>
                <ActionTag action={f.side} /> simulated fill
              </h3>
              <div className="pos-grid">
                <span>Strategy</span><b>{f.strategy_id}</b>
                <span>Decision time</span><b>{time(f.decided_at)}</b>
                <span>Fill time</span><b>{time(f.filled_at)}</b>
                <span>Quantity</span><b>{btc(f.qty)} BTC</b>
                <span>Fill price</span><b>{usd(f.price)}</b>
                <span>Book at fill</span><b>{usd(f.ref_bid)} / {usd(f.ref_ask)}</b>
                <span>Fee</span><b>{f.fee_asset === 'BTC' ? `${f.fee.toFixed(8)} BTC` : `${usd(f.fee)} USDT`} ({usd(f.fee_usdt)} USDT)</b>
                <span>Slippage vs mid</span><b>{f.slippage_bps.toFixed(2)} bps</b>
                <span>Latency</span><b>{f.latency_ms} ms</b>
                <span>Fill model</span><b>{f.model}</b>
              </div>
              <p className="reason">{f.reason}</p>
            </>
          )}
        </aside>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ 3. strategy comparison

interface BacktestRow {
  id: string;
  strategy_id: string;
  period: string;
  start_time: string;
  end_time: string;
  metrics: { netReturn: number; maxDrawdown: number; closedTrades: number; avgExposure: number | null; sharpe: number | null; fees: number; benchmarks: { buyHold: number; exposureMatched: number | null } };
}

interface ComparisonResp {
  forward: PortfolioSummary[];
  curves: { id: number; name: string; points: [number, number][] }[];
  backtests: BacktestRow[];
  divergences: { otherId: number; other: string; sharedDecisions: number; differing: number; pnlDifference: number | null; modelCostUsd: number; recent: { bar_open_time: string; base_action: string; other_action: string; other_reason: string }[] }[];
}

function Comparison({ ov }: { ov: Overview }) {
  const cmp = usePoll<ComparisonResp>('/api/comparison', 30_000);
  const c = cmp.data;
  const curves: EquitySeries[] = useMemo(
    () => (c?.curves ?? []).map((x) => ({ id: String(x.id), label: x.name, color: seriesColor(x.id), points: x.points.map(([t, v]) => ({ t, v })) })),
    [c],
  );
  const btByStrategy = useMemo(() => {
    const m = new Map<string, Record<string, BacktestRow>>();
    for (const b of c?.backtests ?? []) {
      m.set(b.strategy_id, { ...(m.get(b.strategy_id) ?? {}), [b.period]: b });
    }
    return m;
  }, [c]);

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Which strategy performs best for the risk it takes?</h2>
        <span className="muted">
          Costs: {ov.costs.feeBps} bps taker fee/side · forward fills walk the live Binance book + {ov.costs.extraSlippageBps} bps · backtest fills at next-hour open + {ov.costs.backtestSlippageBps} bps
        </span>
      </div>

      <h3><span className="label-kind fwd">FORWARD PAPER</span> live data, simulated fills, same start/capital/limits</h3>
      <div className="table-scroll">
        <table className="data">
          <thead>
            <tr>
              <th>Portfolio</th><th>Strategy</th><th>Status</th><th>Started</th>
              <th className="num">Net return</th><th className="num">Net P&amp;L</th><th className="num">Max DD</th>
              <th className="num">Closed trades</th><th className="num">Avg exposure</th><th className="num">Fees</th>
            </tr>
          </thead>
          <tbody>
            {(c?.forward ?? ov.portfolios).map((p) => (
              <tr key={p.id}>
                <td><i className="dot" style={{ background: seriesColor(p.id) }} /> {p.name} {p.role === 'baseline' && <span className="muted small">(baseline)</span>}</td>
                <td className="mono">{p.strategyId}</td>
                <td><span className={`status s-${p.status}`}>{p.status}</span></td>
                <td>{time(p.startedAt)}</td>
                <td className={`num ${p.netPnl !== null && p.netPnl < 0 ? 'neg' : ''}`}>{pct(p.netPnlPct, 2, true)}</td>
                <td className="num">{signedUsd(p.netPnl)}</td>
                <td className="num">{pct(p.maxDrawdown, 2)}</td>
                <td className="num">{p.closedTrades}</td>
                <td className="num">{pct(p.avgExposure, 0)}</td>
                <td className="num">{usd(p.fees)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <LinesChart series={curves} height={220} empty="Forward equity curves appear as snapshots accumulate." />

      {c && c.divergences.length > 0 && (
        <>
          <h3>Where candidates decided differently from the baseline</h3>
          <div className="table-scroll">
            <table className="data">
              <thead>
                <tr><th>Candidate</th><th className="num">Shared hours</th><th className="num">Different decisions</th><th className="num">Net P&amp;L vs baseline</th><th className="num">Model cost</th><th>Most recent difference</th></tr>
              </thead>
              <tbody>
                {c.divergences.map((d) => (
                  <tr key={d.otherId}>
                    <td><i className="dot" style={{ background: seriesColor(d.otherId) }} /> {d.other}</td>
                    <td className="num">{d.sharedDecisions}</td>
                    <td className="num">{d.differing}</td>
                    <td className="num">{signedUsd(d.pnlDifference)}</td>
                    <td className="num">{usd(d.modelCostUsd)} <span className="muted small">(no model)</span></td>
                    <td className="small">{d.recent[0] ? `${time(d.recent[0].bar_open_time)}: baseline ${d.recent[0].base_action}, candidate ${d.recent[0].other_action} — ${d.recent[0].other_reason}` : DASH}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      <h3><span className="label-kind bt">BACKTEST</span> historical hourly data · dev 2022-01 → 2024-06, validation 2024-07 → 2025-06 · holdout 2025-07 → 2026-11 reserved (not run)</h3>
      <div className="table-scroll">
        <table className="data">
          <thead>
            <tr>
              <th>Strategy</th>
              <th className="num">Dev net</th><th className="num">Dev max DD</th><th className="num">Dev trades</th><th className="num">Dev exposure</th>
              <th className="num">Val net</th><th className="num">Val max DD</th><th className="num">Val trades</th><th className="num">Val exposure</th>
              <th className="num">Val Sharpe</th>
              <th className="num">Exp-matched B&amp;H dev / val</th>
            </tr>
          </thead>
          <tbody>
            {[...btByStrategy.entries()].map(([id, r]) => (
              <tr key={id}>
                <td className="mono">{id}</td>
                {(['dev', 'validation'] as const).flatMap((k) => [
                  <td key={k + 'n'} className={`num ${(r[k]?.metrics.netReturn ?? 0) < 0 ? 'neg' : ''}`}>{pct(r[k]?.metrics.netReturn, 1, true)}</td>,
                  <td key={k + 'd'} className="num">{pct(r[k]?.metrics.maxDrawdown, 1)}</td>,
                  <td key={k + 't'} className="num">{r[k]?.metrics.closedTrades ?? DASH}</td>,
                  <td key={k + 'e'} className="num">{pct(r[k]?.metrics.avgExposure, 0)}</td>,
                ])}
                <td className="num">{r.validation?.metrics.sharpe?.toFixed(2) ?? DASH}</td>
                <td className="num">{pct(r.dev?.metrics.benchmarks.exposureMatched, 1, true)} / {pct(r.validation?.metrics.benchmarks.exposureMatched, 1, true)}</td>
              </tr>
            ))}
            {(() => {
              const any = c?.backtests.find((b) => b.period === 'dev');
              const val = c?.backtests.find((b) => b.period === 'validation');
              if (!any || !val) return null;
              return (
                <tr className="bench-row">
                  <td>Benchmarks: BTC buy &amp; hold · cash</td>
                  <td className="num">{pct(any.metrics.benchmarks.buyHold, 1, true)}</td><td className="num muted">—</td><td></td><td className="num">100%</td>
                  <td className="num">{pct(val.metrics.benchmarks.buyHold, 1, true)}</td><td className="num muted">—</td><td></td><td className="num">100%</td><td></td><td></td>
                </tr>
              );
            })()}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        Exposure-matched buy &amp; hold = constant BTC fraction equal to the strategy's average exposure, rebalanced hourly without costs. A strategy must beat it to show timing skill. No LIVE results exist: live trading is not enabled.
      </p>
    </section>
  );
}
