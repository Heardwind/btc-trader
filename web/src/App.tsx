import { useCallback, useEffect, useMemo, useState } from 'react';
import { Condition, Decision, Overview, PortfolioSummary, SystemEvent, usePoll } from './api';
import { CandleChart, Candle, EquitySeries, FillMarker, LinesChart } from './charts';
import { FuturesHeaderStats, FuturesSection } from './futures';
import { LiveSection } from './live';

type Mode = 'spot' | 'futures' | 'live';
const readMode = (): Mode => {
  const h = window.location.hash.replace('#', '');
  if (h === 'spot' || h === 'futures' || h === 'live') return h;
  const m = localStorage.getItem('mode');
  return m === 'futures' || m === 'live' ? m : 'spot';
};
import { buyHoldFor, minOrderSkips, noExecutedOrders, pickCapital, scopeSpotRuns } from './spot-scope';
import { ACTION_META, ago, btc, countdown, DASH, fmtCondValue, hours, pct, seriesColor, setSeriesOrder, signedUsd, time, usd } from './format';

export function App() {
  const ov = usePoll<Overview>('/api/overview', 5_000);
  const [selected, setSelected] = useState<number | null>(null);
  const [mode, setModeState] = useState<Mode>(readMode);
  const setMode = (m: Mode) => {
    localStorage.setItem('mode', m);
    window.history.replaceState(null, '', `#${m}`);
    setModeState(m);
  };
  useEffect(() => {
    const onHash = () => setModeState(readMode());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const [showArchived, setShowArchived] = useState(() => localStorage.getItem('showArchived') === '1');
  const toggleArchived = () => {
    localStorage.setItem('showArchived', showArchived ? '0' : '1');
    setShowArchived(!showArchived);
  };
  const all = ov.data?.portfolios ?? [];
  setSeriesOrder(all.map((x) => x.id));
  const portfolios = showArchived ? all : all.filter((x) => !x.archived);
  const nArchived = all.length - all.filter((x) => !x.archived).length;
  const pid = (selected !== null && portfolios.some((x) => x.id === selected) ? selected : null) ?? portfolios.find((p) => p.status === 'active' || p.status === 'testing')?.id ?? portfolios[0]?.id ?? null;
  const p = portfolios.find((x) => x.id === pid) ?? null;

  return (
    <div className="page">
      <Header ov={ov.data} apiError={ov.error} apiAt={ov.at} mode={mode} />
      <ModeSwitch mode={mode} setMode={setMode} />
      {mode === 'futures' && <FuturesSection />}
      {mode === 'live' && <LiveSection />}
      {mode === 'spot' && (
        <div className="intro">
          <b>Spot paper trading.</b> Each tab is a strategy with its own simulated USDT balance (shown as starting capital). It buys and sells real-priced BTC (never borrowed), so it can only profit when BTC goes up.
          Pick a strategy tab to see its balance, why it made each decision, and its trades on the chart. Nothing here touches a real exchange account.
        </div>
      )}
      {mode === 'spot' && portfolios.length > 0 && (
        <nav className="tabs" aria-label="Portfolio">
          {portfolios.map((x) => (
            <button key={x.id} className={x.id === pid ? 'tab active' : 'tab'} onClick={() => setSelected(x.id)}>
              <i className="dot" style={{ background: seriesColor(x.id) }} />
              {x.name}
              <span className={`status s-${x.status}`}>{x.status}</span>
              <span className={x.netPnl !== null && x.netPnl < 0 ? 'neg' : 'pos'}>{pct(x.netPnlPct, 2, true)}</span>
            </button>
          ))}
          {nArchived > 0 && (
            <label className="archive-toggle" title="Archived portfolios keep their strategy ids, balances, decisions, fills and backtests but no longer place paper orders.">
              <input type="checkbox" checked={showArchived} onChange={toggleArchived} /> Show archived ({nArchived})
            </label>
          )}
        </nav>
      )}
      {!ov.data && !ov.error && <div className="panel">Loading…</div>}
      {mode === 'spot' && p && (
        <>
          {p.archived && <div className="panel archived-note"><b>Archived</b> — {p.archivedNote ?? 'no longer trades'}. History below is preserved; no new paper orders are created.</div>}
          <PortfolioOverview p={p} />
          <div className="grid-2">
            <StrategyState portfolioId={p.id} />
            <ActivityFeed portfolioId={p.id} />
          </div>
          <BtcChart portfolioId={p.id} />
          <Comparison ov={ov.data!} showArchived={showArchived} />
        </>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ header

function ModeSwitch({ mode, setMode }: { mode: Mode; setMode: (m: Mode) => void }) {
  const opts: { key: Mode; title: string; sub: string }[] = [
    { key: 'spot', title: 'Spot', sub: 'buy BTC with USDT · long only' },
    { key: 'futures', title: 'Futures', sub: 'BTCUSDT perpetual · long and short · 20 / 50 / 90 USDT' },
    { key: 'live', title: 'Live (Binance Spot)', sub: 'real-account execution · testnet / production' },
  ];
  return (
    <div className="mode-switch" role="tablist" aria-label="Trading mode">
      {opts.map((o) => (
        <button key={o.key} role="tab" aria-selected={mode === o.key} className={mode === o.key ? 'on' : ''} onClick={() => setMode(o.key)}>
          <span className="ms-title">{o.title}</span>
          <span className="ms-sub">{o.sub}</span>
        </button>
      ))}
    </div>
  );
}

function Header({ ov, apiError, apiAt, mode }: { ov: Overview | null; apiError: string | null; apiAt: number | null; mode: Mode }) {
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
        <span className="muted">
          {mode === 'live' ? 'Binance spot · real-account execution layer' : mode === 'spot' ? 'Binance spot · long/flat · hourly decisions · simulated fills on live data' : 'Binance USDⓈ-M perpetual · long/short · hourly decisions · simulated fills on live data'}
        </span>
      </div>
      {mode === 'futures' ? (
        <FuturesHeaderStats />
      ) : (
      <div className="header-stats">
        <Stat label="BTC/USDT mid" value={usd(m?.mid ?? null)} stale={!!m?.bookStale} />
        <Stat label="Spread" value={m?.spreadBps !== null && m?.spreadBps !== undefined ? `${m.spreadBps.toFixed(3)} bps` : DASH} stale={!!m?.bookStale} />
        <Stat label="Last market data" value={ago(bookAge)} stale={!!m?.bookStale} warn={m?.bookStale ? 'STALE' : undefined} />
        <Stat label="Next decision" value={ov ? countdown(ov.engine.nextDecisionAt - now) : DASH} />
        {ov?.risk.emergencyStop && <span className="badge critical">⛔ Emergency stop ON</span>}
      </div>
      )}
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
        <Kpi label="Fees paid" value={`${usd(p.fees)} USDT`} sub={`${p.closedTrades} closed ${p.kind === 'ladder' ? 'lot(s)' : 'trade(s)'}`} />
      </div>
      {p.lots && (
        <div className="kpis">
          <Kpi label="Open lots" value={`${p.lots.openLots}`} sub={`${usd(p.lots.deployedUsdt)} USDT deployed`} />
          <Kpi label="Closed lots" value={`${p.lots.closedLots}`} sub={`avg hold ${hours(p.lots.avgHoldHoursClosed)}`} />
          <Kpi label="Realized P&L" value={`${signedUsd(p.lots.realizedPnl)} USDT`} sub="closed lots, after fees" />
          <Kpi label="Unrealized P&L" value={`${signedUsd(p.lots.unrealizedPnl)} USDT`} sub="open lots at mid (in equity)" />
          <Kpi label="Oldest open lot" value={hours(p.lots.oldestOpenAgeHours)} />
        </div>
      )}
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
  ladder: LadderView | null;
  markStale?: boolean;
  nextDecisionAt: number;
}

interface LadderView {
  reference: number | null;
  referenceFrozen: boolean;
  lotUsdt: number;
  levels: { level: number; price: number; armed: boolean; openLotId: string | null }[];
  nextBuy: { level: number; price: number; distancePct: number | null } | null;
  lots: {
    id: string; level: number; entryTime: number; entryPrice: number; qty: number; cost: number; ageHours: number;
    marketValue: number | null; unrealizedPnl: number | null; unrealizedPnlPct: number | null;
    targetPct: number; targetPrice: number; nextTargetChange: { inHours: number; targetPct: number } | null;
  }[];
}

/** Paper view of a lot ladder: every open lot on its own, the levels, and the next eligible buy. */
function LadderPanel({ l, stale }: { l: LadderView; stale?: boolean }) {
  const totalU = l.lots.reduce((a, x) => a + (x.unrealizedPnl ?? 0), 0);
  return (
    <div className="position">
      <div className="position-title">
        {l.lots.length ? `${l.lots.length} open lot(s), ${usd(l.lots.reduce((a, x) => a + x.cost, 0))} USDT deployed` : 'No open lots'}
        {stale && <span className="badge serious"> ⚠ mark price stale</span>}
      </div>
      {l.lots.length > 0 && (
        <table className="data small">
          <thead>
            <tr><th>Lot</th><th className="num">Entry</th><th className="num">BTC</th><th className="num">Cost</th><th className="num">Value now</th><th className="num">P&amp;L now</th><th className="num">Age</th><th className="num">Exit target</th></tr>
          </thead>
          <tbody>
            {l.lots.map((x) => (
              <tr key={x.id}>
                <td>L{x.level} <span className="muted small">#{x.id}</span></td>
                <td className="num">{usd(x.entryPrice)}</td>
                <td className="num">{btc(x.qty)}</td>
                <td className="num">{usd(x.cost)}</td>
                <td className="num">{usd(x.marketValue)}</td>
                <td className={`num ${(x.unrealizedPnl ?? 0) < 0 ? 'neg' : 'pos'}`}>{signedUsd(x.unrealizedPnl)} <span className="small">({pct(x.unrealizedPnlPct, 2, true)})</span></td>
                <td className="num">{hours(x.ageHours)}</td>
                <td className="num">
                  {usd(x.targetPrice, 0)} <span className="muted small">({pct(x.targetPct, 0)} net)</span>
                  {x.nextTargetChange && <div className="muted small">→ {pct(x.nextTargetChange.targetPct, 0)} in {hours(x.nextTargetChange.inHours)}</div>}
                </td>
              </tr>
            ))}
            <tr className="bench-row"><td colSpan={5}>Open lots, unrealized (included in total equity)</td><td className={`num ${totalU < 0 ? 'neg' : ''}`}>{signedUsd(totalU)}</td><td></td><td></td></tr>
          </tbody>
        </table>
      )}
      <div className="pos-grid" style={{ marginTop: 8 }}>
        <span>Reference R</span><b>{usd(l.reference, 0)} <small className="muted">{l.referenceFrozen ? 'frozen while lots are open' : '72h high close, trailing while flat'}</small></b>
        <span>Levels</span>
        <b>
          {l.levels.map((v) => (
            <span key={v.level} className="lvl">
              L{v.level} {usd(v.price, 0)} <small className="muted">{v.openLotId ? 'lot open' : v.armed ? 'armed' : 'waiting for a close above'}</small>
            </span>
          ))}
        </b>
        <span>Next eligible buy</span>
        <b>{l.nextBuy ? <>L{l.nextBuy.level} at ≤ {usd(l.nextBuy.price, 0)} <small className="muted">({pct(l.nextBuy.distancePct, 2, true)} from mid), {usd(l.lotUsdt, 0)} USDT</small></> : <span className="muted">none armed below the price</span>}</b>
      </div>
    </div>
  );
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
      {s?.ladder && <LadderPanel l={s.ladder} stale={s.markStale} />}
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

interface ComparisonResp {
  forward: PortfolioSummary[];
  curves: { id: number; name: string; points: [number, number][] }[];
  divergences: { otherId: number; other: string; sharedDecisions: number; differing: number; pnlDifference: number | null; modelCostUsd: number; recent: { bar_open_time: string; base_action: string; other_action: string; other_reason: string }[] }[];
}

function Comparison({ ov, showArchived }: { ov: Overview; showArchived: boolean }) {
  const cmp = usePoll<ComparisonResp>('/api/comparison', 30_000);
  const c = cmp.data;
  const hidden = useMemo(() => new Set(showArchived ? [] : ov.portfolios.filter((x) => x.archived).map((x) => x.id)), [ov.portfolios, showArchived]);
  const curves: EquitySeries[] = useMemo(
    () => (c?.curves ?? []).filter((x) => !hidden.has(x.id)).map((x) => ({ id: String(x.id), label: x.name, color: seriesColor(x.id), points: x.points.map(([t, v]) => ({ t, v })) })),
    [c, hidden],
  );

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Which strategy performs best for the risk it takes?</h2>
        <span className="muted">
          Costs: {ov.costs.feeBps} bps taker fee/side · forward fills walk the live Binance book + {ov.costs.extraSlippageBps} bps · backtest fills at next-hour open + {ov.costs.backtestSlippageBps} bps
        </span>
      </div>

      <h3><span className="label-kind fwd">FORWARD PAPER</span> live data, simulated fills, same costs and limits; each portfolio keeps its own starting capital</h3>
      <div className="table-scroll">
        <table className="data">
          <thead>
            <tr>
              <th>Portfolio</th><th>Strategy</th><th>Status</th><th>Started</th>
              <th className="num">Starting capital</th><th className="num">Net return</th><th className="num">Net P&amp;L</th><th className="num">Max DD</th>
              <th className="num">Closed trades</th><th className="num">Avg exposure</th><th className="num">Fees</th>
            </tr>
          </thead>
          <tbody>
            {(c?.forward ?? ov.portfolios).filter((p) => !hidden.has(p.id)).map((p) => (
              <tr key={p.id}>
                <td><i className="dot" style={{ background: seriesColor(p.id) }} /> {p.name} {p.role === 'baseline' && <span className="muted small">(baseline)</span>}</td>
                <td className="mono">{p.strategyId}</td>
                <td><span className={`status s-${p.status}`}>{p.status}</span></td>
                <td>{time(p.startedAt)}</td>
                <td className="num">{usd(p.startingCapital, 0)} USDT</td>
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

      {showArchived && c && c.divergences.length > 0 && (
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

      <BacktestResults ov={ov} />
      <p className="muted small">
        No LIVE results exist: live trading is not enabled. Every portfolio above is PAPER.
      </p>
    </section>
  );
}

// ------------------------------------------------------------------ 3b. backtests: what the starting capital became

interface BtMetrics {
  startEquity: number;
  endEquity: number;
  netReturn: number;
  maxDrawdown: number;
  fees: number;
  fills?: number;
  closedTrades: number;
  avgExposure: number | null;
  sharpe: number | null;
  counts?: Record<string, number>;
  benchmarks: { buyHold: number; buyHoldMaxDrawdown?: number; exposureMatched: number | null; exposureMatchedMaxDrawdown?: number | null };
  ladder?: {
    closedLots: number; openLots: number; avgHoldHoursClosed: number | null; medianHoldHoursClosed: number | null; oldestOpenAgeHours: number | null;
    peakDeployedUsdt: number; avgDeployedUsdt: number; realizedPnl: number; unrealizedPnl: number; dustValue: number; exitsByTarget: Record<string, number>;
  };
}
interface BtRun {
  strategyId: string;
  name: string;
  description: string;
  tag: string | null;
  verdict: 'rejected' | 'passed' | 'pending' | null;
  verdictNote: string | null;
  capital: number;
  period: string;
  createdAt: string;
  metrics: BtMetrics;
  equity: [number, number][];
  stress: { variant: string; netReturn: number; exposureMatched: number | null } | null;
}
interface BacktestsResp {
  capitals: number[];
  primaryCapital: number;
  costs: { feeBps: number; slippageBps: number; fill: string; minOrder: string };
  periods: { key: string; start: number; end: number; status: 'run' | 'reserved' }[];
  runs: BtRun[];
  buyHold: Record<string, Record<string, [number, number][]>>;
}

const PERIOD_LABEL: Record<string, string> = { dev: 'Development', validation: 'Validation', holdout: 'Holdout' };
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const VERDICT_LABEL: Record<string, string> = { rejected: 'Rejected', passed: 'Passed', pending: 'Pending' };
const readSpotCapital = () => {
  const v = Number(localStorage.getItem('spotCapital'));
  return Number.isFinite(v) && v > 0 ? v : null;
};

function BacktestResults({ ov }: { ov: Overview }) {
  const bt = usePoll<BacktestsResp>('/api/backtests', 300_000);
  const [period, setPeriod] = useState<string>('validation');
  const [storedCap, setStoredCap] = useState<number | null>(readSpotCapital);
  const d = bt.data;
  const cap = d ? pickCapital(d.capitals, d.primaryCapital, storedCap) : storedCap ?? 90;
  const chooseCap = (c: number) => {
    localStorage.setItem('spotCapital', String(c));
    setStoredCap(c);
  };
  const per = d?.periods.find((p) => p.key === period);
  const colorOf = useCallback(
    (sid: string, i: number) => {
      const p = ov.portfolios.find((x) => x.strategyId === sid);
      return p ? seriesColor(p.id) : seriesColor(i + 1);
    },
    [ov.portfolios],
  );
  const rows = useMemo(() => scopeSpotRuns(d?.runs ?? [], cap, period), [d, period, cap]);
  const curves: EquitySeries[] = useMemo(() => {
    const out: EquitySeries[] = rows.map((r, i) => ({ id: r.strategyId, label: r.name, color: colorOf(r.strategyId, i), points: r.equity.map(([t, v]) => ({ t, v })) }));
    const bh = buyHoldFor(d?.buyHold, cap, period);
    if (bh?.length) out.push({ id: 'bh', label: 'BTC buy & hold (no costs)', color: '#8a8f98', dashed: true, points: bh.map(([t, v]) => ({ t, v })) });
    return out;
  }, [rows, d, period, colorOf, cap]);

  const bench = rows[0]?.metrics.benchmarks;
  return (
    <>
      <div className="panel-head small">
        <h3 style={{ margin: 0 }}>
          <span className="label-kind bt">BACKTEST</span> What {usd(cap, 0)} USDT became
        </h3>
        <div className="seg" role="tablist" aria-label="Starting balance">
          {(d?.capitals ?? []).map((c) => (
            <button key={c} className={c === cap ? 'on' : ''} onClick={() => chooseCap(c)} title={c === d?.primaryCapital ? 'Primary starting balance' : undefined}>
              {usd(c, 0)} USDT{c === d?.primaryCapital ? ' (primary)' : ''}
            </button>
          ))}
        </div>
        <div className="seg" role="tablist" aria-label="Backtest period">
          {(d?.periods ?? []).map((p) => (
            <button
              key={p.key}
              className={p.key === period ? 'on' : ''}
              disabled={p.status === 'reserved'}
              title={p.status === 'reserved' ? 'Reserved for the final, pre-committed evaluation; not run.' : undefined}
              onClick={() => setPeriod(p.key)}
            >
              {PERIOD_LABEL[p.key] ?? p.key} {p.status === 'reserved' ? '(reserved)' : ''}
            </button>
          ))}
        </div>
      </div>
      {bt.error && <p className="neg small">Backtest results unavailable: {bt.error}</p>}
      {!d && !bt.error && <p className="muted small">Loading backtests…</p>}
      {d && per && (
        <p className="muted small">
          {day(per.start)} → {day(per.end - 1)} UTC · start {usd(cap, 0)} USDT for every row and benchmark · {d.costs.feeBps} bps taker fee/side · fills at the {d.costs.fill.replace('± slippage', `± ${d.costs.slippageBps} bps`)} · {d.costs.minOrder} · identical for every strategy
        </p>
      )}
      {d && rows.length === 0 && <p className="muted small">No backtest has been run for this period at {usd(cap, 0)} USDT. Run <span className="mono">pnpm backtest</span>.</p>}
      {rows.length > 0 && (
        <>
          <div className="table-scroll">
            <table className="data">
              <thead>
                <tr>
                  <th>Strategy</th>
                  <th className="num">Ending balance</th>
                  <th className="num">Net P&amp;L</th>
                  <th className="num">Net %</th>
                  <th className="num">Max DD</th>
                  <th className="num">Fees</th>
                  <th className="num" title="Executed orders, incl. partial rebalances">Trades (fills)</th>
                  <th className="num" title="Flat → position → flat">Round trips</th>
                  <th className="num">Avg exposure</th>
                  <th className="num" title="Net return minus the return of holding the same average BTC fraction constantly (no costs)">vs exposure-matched B&amp;H</th>
                  <th className="num" title="Net return with backtest slippage doubled">At 2× slippage</th>
                  <th className="num" title="Orders the strategy wanted that the exchange minimum (5 USDT notional, 0.00001 BTC step) would have rejected; not sent">Below min. order</th>
                  <th title="Verdict against the strategy's own pre-registered criteria (docs/RESEARCH.md)">Research verdict</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const m = r.metrics;
                  const em = m.benchmarks.exposureMatched;
                  const edge = em === null || noExecutedOrders(r) ? null : m.netReturn - em; // no trades: nothing to compare
                  const pnl = m.endEquity - cap;
                  return (
                    <tr key={r.strategyId} className={r.verdict === 'rejected' ? 'row-rejected' : ''}>
                      <td title={r.description}>
                        <i className="dot" style={{ background: colorOf(r.strategyId, i) }} /> {r.name}{' '}
                        {r.tag && <span className="tag-new">{r.tag}</span>}
                        <div className="mono muted">{r.strategyId}</div>
                        {noExecutedOrders(r) && <div className="small neg">No feasible trades at {usd(cap, 0)} USDT</div>}
                      </td>
                      <td className="num"><b>{usd(m.endEquity)}</b></td>
                      <td className={`num ${pnl < 0 ? 'neg' : 'pos'}`}>{signedUsd(pnl)}</td>
                      <td className={`num ${pnl < 0 ? 'neg' : 'pos'}`}>{pct(m.endEquity / cap - 1, 1, true)}</td>
                      <td className="num">{pct(m.maxDrawdown, 1)}</td>
                      <td className="num">{usd(m.fees)}</td>
                      <td className="num">{m.fills ?? DASH}</td>
                      <td className="num">{m.closedTrades}</td>
                      <td className="num">{pct(m.avgExposure, 0)}</td>
                      <td className={`num ${edge !== null && edge < 0 ? 'neg' : ''}`}>
                        {edge === null ? DASH : `${edge >= 0 ? '✓' : '✗'} ${pct(edge, 1, true)}`}
                      </td>
                      <td className={`num ${r.stress && r.stress.netReturn < 0 ? 'neg' : ''}`}>{r.stress ? pct(r.stress.netReturn, 1, true) : DASH}</td>
                      <td className="num">{minOrderSkips(r)}</td>
                      <td title={r.verdictNote ?? undefined}>{r.verdict ? <span className={`verdict v-${r.verdict}`}>{VERDICT_LABEL[r.verdict]}</span> : DASH}</td>
                    </tr>
                  );
                })}
                {bench && (
                  <>
                    <tr className="bench-row">
                      <td>BTC buy &amp; hold (no costs)</td>
                      <td className="num">{usd(cap * (1 + bench.buyHold))}</td>
                      <td className="num">{signedUsd(cap * bench.buyHold)}</td>
                      <td className="num">{pct(bench.buyHold, 1, true)}</td>
                      <td className="num">{bench.buyHoldMaxDrawdown === undefined ? DASH : pct(bench.buyHoldMaxDrawdown, 1)}</td>
                      <td className="num">{usd(0)}</td>
                      <td className="num">—</td><td className="num">—</td><td className="num">100%</td><td></td><td></td><td></td><td className="small muted">benchmark</td>
                    </tr>
                    <tr className="bench-row">
                      <td>Cash (USDT)</td>
                      <td className="num">{usd(cap)}</td>
                      <td className="num">{signedUsd(0)}</td>
                      <td className="num">{pct(0, 1, true)}</td>
                      <td className="num">{pct(0, 1)}</td>
                      <td className="num">{usd(0)}</td>
                      <td className="num">0</td><td className="num">0</td><td className="num">0%</td><td></td><td></td><td></td><td className="small muted">benchmark</td>
                    </tr>
                  </>
                )}
              </tbody>
            </table>
          </div>
          <LadderTable rows={rows} cap={cap} colorOf={colorOf} />
          <LinesChart series={curves} height={260} empty="No equity curve stored for this period." />
          <p className="muted small">
            Ending balance is marked to market at the period's last hourly close; an open position is not sold. Net P&amp;L is after all fees and slippage.
            Every row, the buy-and-hold row, the cash row and the curves start from the selected {usd(cap, 0)} USDT. Rows labelled <b>Rejected</b> failed their own pre-registered criteria: they are kept for the record and are not paper-traded candidates.
            Trades = executed orders; a volatility-targeted portfolio rebalances without ever going flat, so it has fills but few or no round trips.
            Exposure-matched B&amp;H holds the strategy's average BTC fraction constantly (rebalanced hourly, no costs): beating it is what shows timing or sizing skill.
            The holdout ({d?.periods.find((p) => p.key === 'holdout') ? `${day(d.periods.find((p) => p.key === 'holdout')!.start)} → ${day(d.periods.find((p) => p.key === 'holdout')!.end - 1)}` : 'reserved'}) has not been run.
          </p>
        </>
      )}
    </>
  );
}

/** H4 lot-ladder details for the selected period, plus the H4-B − H4-A difference. */
function LadderTable({ rows, cap, colorOf }: { rows: BtRun[]; cap: number; colorOf: (sid: string, i: number) => string }) {
  const ls = rows.filter((r) => r.metrics.ladder);
  if (!ls.length) return null;
  const a = ls.find((r) => r.strategyId === 'ladder_fixed2@1');
  const b = ls.find((r) => r.strategyId === 'ladder_aging@1');
  return (
    <>
      <h3>Lot ladders (H4): where the P&amp;L sits and how long capital was tied up</h3>
      <div className="table-scroll">
        <table className="data">
          <thead>
            <tr>
              <th>Variant</th>
              <th className="num">Ending equity</th>
              <th className="num" title="Closed lots: proceeds after fee − cost">Realized</th>
              <th className="num" title="Open lots at the period's last close − cost (included in equity)">Unrealized</th>
              <th className="num" title="Sub-step BTC left after sales, at market">Dust</th>
              <th className="num">Closed lots</th>
              <th className="num">Open at end</th>
              <th className="num">Avg hold (closed)</th>
              <th className="num">Median hold</th>
              <th className="num">Oldest open lot</th>
              <th className="num">Peak deployed</th>
              <th className="num">Avg deployed</th>
              <th>Exits by target</th>
            </tr>
          </thead>
          <tbody>
            {ls.map((r, i) => {
              const L = r.metrics.ladder!;
              return (
                <tr key={r.strategyId}>
                  <td><i className="dot" style={{ background: colorOf(r.strategyId, i) }} /> {r.name}</td>
                  <td className="num"><b>{usd(r.metrics.endEquity)}</b></td>
                  <td className={`num ${L.realizedPnl < 0 ? 'neg' : 'pos'}`}>{signedUsd(L.realizedPnl)}</td>
                  <td className={`num ${L.unrealizedPnl < 0 ? 'neg' : ''}`}>{signedUsd(L.unrealizedPnl)}</td>
                  <td className="num muted">{signedUsd(L.dustValue)}</td>
                  <td className="num">{L.closedLots}</td>
                  <td className="num">{L.openLots}</td>
                  <td className="num">{hours(L.avgHoldHoursClosed)}</td>
                  <td className="num">{hours(L.medianHoldHoursClosed)}</td>
                  <td className="num">{hours(L.oldestOpenAgeHours)}</td>
                  <td className="num">{usd(L.peakDeployedUsdt, 0)}</td>
                  <td className="num">{usd(L.avgDeployedUsdt, 0)}</td>
                  <td className="small">{Object.entries(L.exitsByTarget).sort((x, y) => y[0].localeCompare(x[0], undefined, { numeric: true })).map(([k, v]) => `${v} at ${k}`).join(' · ') || DASH}</td>
                </tr>
              );
            })}
            {a && b && (
              <tr className="bench-row">
                <td>H4-B − H4-A</td>
                <td className="num">{signedUsd(b.metrics.endEquity - a.metrics.endEquity)} <span className="small">({pct((b.metrics.endEquity - a.metrics.endEquity) / cap, 2, true)} pts)</span></td>
                <td className="num">{signedUsd(b.metrics.ladder!.realizedPnl - a.metrics.ladder!.realizedPnl)}</td>
                <td className="num">{signedUsd(b.metrics.ladder!.unrealizedPnl - a.metrics.ladder!.unrealizedPnl)}</td>
                <td></td>
                <td className="num">{b.metrics.ladder!.closedLots - a.metrics.ladder!.closedLots >= 0 ? '+' : ''}{b.metrics.ladder!.closedLots - a.metrics.ladder!.closedLots}</td>
                <td></td>
                <td className="num">{a.metrics.ladder!.avgHoldHoursClosed && b.metrics.ladder!.avgHoldHoursClosed ? pct(b.metrics.ladder!.avgHoldHoursClosed / a.metrics.ladder!.avgHoldHoursClosed - 1, 0, true) : DASH}</td>
                <td colSpan={5}></td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        Ending equity = {usd(cap, 0)} + realized + unrealized + dust; lots still open at the end are valued at the last hourly close (no exit fee deducted), so profitable exits cannot hide losses on unsold BTC.
        Ladder decisions use hourly closes only and fill at the next open (± slippage, taker fee); candle highs/lows are never used, so no buy and sell is assumed inside one candle.
      </p>
    </>
  );
}
