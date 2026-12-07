import { useCallback, useMemo, useState } from 'react';
import { usePoll } from './api';
import { Candle, CandleChart, EquitySeries, LinesChart } from './charts';
import { btc, countdown, DASH, hours, pct, seriesColor, signedUsd, time, usd } from './format';
import { StrategyInfo } from './connect';
import { ActionTag, ConditionList, LadderPanel, LadderView } from './ui';

/* Spot-style views of a live account: worth + equity vs buy & hold, what the bot is doing (the strategy's own
   conditions), why it decided (cycle history), and the BTC chart with the account's real fills. Read-only. */

type Cond = { key: string; label: string; met: boolean | null; value: number | null; threshold: number | null; op: '>' | '>=' | '<' | '<=' | 'info'; unit?: string; role: 'entry' | 'filter' | 'exit' };
type Eval = { action: string; reason: string; conditions: Cond[]; asOf?: number; barOpen?: number };
type StateResp = {
  strategy: StrategyInfo | null; markPrice: number | null; markAt: number | null; nextHourlyClose: number; nextDailyClose: number;
  holdings: { btc: number; usdt: number; equity: number | null; share: number };
  kind: 'position' | 'ladder'; reason?: string;
  target?: { share: number | null; band: number; reason: string; asOfDailyClose: number };
  lastDecision?: (Eval & { barOpen: number }) | null; provisional: Eval | null; ladder?: LadderView | null;
};
export type LiveAcct = {
  id: number; name: string; environment: string; strategyId: string; state: string; lastCycleAt: string | null; strategy: StrategyInfo | null;
  cycle: null | { status: string; waitingFor: string | null; targetShare: number | null };
  now: { assets: { asset: string; qty: number; valueUsdt: number | null }[]; equityUsdt: number | null; btcShare: number | null };
  performance: { equityUsdt: number | null; netContributionsUsdt: number; tradingPnlUsdt: number | null; timeWeightedReturn: number | null; feesUsdt: number; fills: number };
  lots: { status: string; cost_usdt: number; realized_pnl: number | null }[];
};

const liveColor = (id: number) => seriesColor(1000 + id);

export function LiveWorth({ a }: { a: LiveAcct }) {
  const [range, setRange] = useState<'1d' | '7d' | 'all'>('all');
  const eq = usePoll<{ points: { ts: number; equity: number; contributions: number; benchmark: number | null }[] }>(`/api/live/${a.id}/equity?range=${range}`, 30_000);
  const series: EquitySeries[] = useMemo(() => {
    const pts = eq.data?.points ?? [];
    return [
      { id: 'eq', label: `${a.name} (real account, ${a.environment})`, color: liveColor(a.id), points: pts.map((x) => ({ t: x.ts, v: x.equity })) },
      { id: 'bh', label: 'BTC buy & hold of the same deposits', color: '#9c9c9c', dashed: true, points: pts.filter((x) => x.benchmark !== null).map((x) => ({ t: x.ts, v: x.benchmark! })) },
      { id: 'dep', label: 'Net deposits', color: '#c7b37a', dashed: true, points: pts.map((x) => ({ t: x.ts, v: x.contributions })) },
    ];
  }, [eq.data, a.id, a.name, a.environment]);
  const p = a.performance;
  const qty = (x: string) => a.now.assets.find((y) => y.asset === x)?.qty ?? 0;
  const btcVal = a.now.assets.find((y) => y.asset === 'BTC')?.valueUsdt ?? null;
  const ladder = a.strategy?.kind === 'ladder';
  const open = a.lots.filter((l) => l.status === 'OPEN');
  const closed = a.lots.filter((l) => l.status === 'CLOSED');
  const pnlPct = p.tradingPnlUsdt !== null && p.netContributionsUsdt > 0 ? p.tradingPnlUsdt / p.netContributionsUsdt : null;
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>How much is the account worth?</h2>
        <span className="muted">
          {a.strategy ? `${a.strategy.tag} · ${a.strategy.name.replace(new RegExp(`^${a.strategy.tag} `), '')}` : a.strategyId} · {a.environment === 'production' ? 'PRODUCTION' : 'Spot Testnet'} · reconciled Binance balances, valued at the last cycle's prices
        </span>
      </div>
      <div className="kpis">
        <div className="kpi hero">
          <div className="kpi-label">Total equity</div>
          <div className="kpi-value">{usd(p.equityUsdt)} <small>USDT</small></div>
          <div className={p.tradingPnlUsdt !== null && p.tradingPnlUsdt < 0 ? 'kpi-sub neg' : 'kpi-sub pos'}>
            {signedUsd(p.tradingPnlUsdt)} USDT · {pct(pnlPct, 2, true)} trading P&amp;L (deposits excluded)
          </div>
        </div>
        <Kpi label="Net deposits" value={`${usd(p.netContributionsUsdt)} USDT`} sub={`time-weighted return ${pct(p.timeWeightedReturn, 2, true)}`} />
        <Kpi label="Available USDT" value={usd(qty('USDT'))} />
        <Kpi label="BTC held" value={btc(qty('BTC'))} sub={`${usd(btcVal)} USDT`} />
        <Kpi label="Exposure to BTC" value={pct(a.now.btcShare, 1)} sub={ladder ? 'lots decide (no target share)' : `target ${pct(a.cycle?.targetShare ?? null, 1)}`} />
        <Kpi label="Fees paid" value={`${usd(p.feesUsdt)} USDT`} sub={`${p.fills} fill(s)`} />
      </div>
      {ladder && (
        <div className="kpis">
          <Kpi label="Open lots" value={`${open.length}`} sub={`${usd(open.reduce((s, l) => s + l.cost_usdt, 0))} USDT deployed`} />
          <Kpi label="Closed lots" value={`${closed.length}`} />
          <Kpi label="Realized P&L" value={`${signedUsd(closed.reduce((s, l) => s + (l.realized_pnl ?? 0), 0))} USDT`} sub="closed lots, after fees" />
        </div>
      )}
      <div className="panel-head small">
        <h3>Equity vs BTC buy &amp; hold</h3>
        <div className="seg" role="group" aria-label="Range">
          {(['1d', '7d', 'all'] as const).map((r) => (
            <button key={r} className={r === range ? 'on' : ''} onClick={() => setRange(r)}>{r === 'all' ? 'Since inception' : r.toUpperCase()}</button>
          ))}
        </div>
      </div>
      <LinesChart series={series} height={240} empty="Collecting equity snapshots (one per scheduler cycle)…" />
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

export function LiveDoing({ a }: { a: LiveAcct }) {
  const st = usePoll<StateResp>(`/api/live/${a.id}/state`, 15_000);
  const s = st.data;
  const c = a.cycle;
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>What is the bot doing?</h2>
        {s?.strategy && <span className="muted">{s.strategy.description}</span>}
      </div>
      <div className="position">
        <div className="position-title">
          Scheduler: <span className={`status s-${a.state}`}>{a.state}</span> {c && <b>{c.status}</b>}
        </div>
        <p className="reason">{c ? c.waitingFor ?? 'nothing: the last cycle completed its orders' : 'no cycle yet'}</p>
        {s?.strategy && (
          <p className="small muted">
            Research verdict: <span className={`verdict v-${s.strategy.verdict}`}>{s.strategy.verdict}</span> {s.strategy.verdictNote}
          </p>
        )}
      </div>
      {!s && <div className="muted">Loading…</div>}
      {s?.kind === 'ladder' && s.ladder && <LadderPanel l={s.ladder} />}
      {s?.kind === 'ladder' && s.provisional && (
        <>
          <h3>At the last hourly close ({time(s.provisional.asOf!)}): <ActionTag action={s.provisional.action} /></h3>
          <p className="reason">{s.provisional.reason}</p>
          <ConditionList conditions={s.provisional.conditions} />
          <p className="muted small">Ladders decide at every hourly close; next in {countdown(s.nextHourlyClose + 60_000 - Date.now())}. Orders only when trading is started.</p>
        </>
      )}
      {s?.kind === 'ladder' && !s.ladder && <p className="muted">{s.reason}</p>}
      {s?.kind === 'position' && (
        <>
          <div className="position">
            <div className="position-title">{s.holdings.share > 0.001 ? 'Holding BTC' : 'In USDT'}</div>
            <div className="pos-grid">
              <span>BTC</span><b>{btc(s.holdings.btc)} BTC</b>
              <span>Mark (last 1h close)</span><b>{usd(s.markPrice)}</b>
              <span>BTC share now</span><b>{pct(s.holdings.share, 1)}</b>
              <span>Target share</span><b>{pct(s.target?.share ?? null, 1)} <small className="muted">{s.target?.reason}</small></b>
              {s.target && s.target.band > 0 && <><span>Rebalance band</span><b>{pct(s.target.band, 1)} <small className="muted">only at a daily close or after a deposit</small></b></>}
            </div>
          </div>
          {s.lastDecision && (
            <>
              <h3>At the last daily close ({time(s.lastDecision.barOpen + 3_600_000)}): <ActionTag action={s.lastDecision.action} /></h3>
              <p className="reason">{s.lastDecision.reason}</p>
              <ConditionList conditions={s.lastDecision.conditions} />
            </>
          )}
          {s.provisional && (
            <details className="last-decision">
              <summary>If the daily close were the last hourly close ({time(s.provisional.asOf!)}): <ActionTag action={s.provisional.action} /></summary>
              <p className="reason">{s.provisional.reason}</p>
              <ConditionList conditions={s.provisional.conditions} />
            </details>
          )}
          <p className="muted small">Decides at the 00:00 UTC daily close; next in {countdown(s.nextDailyClose - Date.now())}.</p>
        </>
      )}
    </section>
  );
}

type FeedOrder = { id: string; client_order_id: string; purpose: string; side: string; price: string; quantity: string; status: string; executed_qty: number; cumm_quote_qty: number; reason: string | null; last_error: string | null; fee_usdt: number; fills: number };
type FeedItem =
  | { kind: 'cycle'; t: number; until: number; count: number; status: string; waitingFor: string | null; notes: string[]; planned: string[]; targetShare: number | null; actualShare: number | null; orders: FeedOrder[] }
  | { kind: 'flow'; t: number; id: string; asset: string; amount: number; value_usdt: number | null; source: string; note: string | null }
  | { kind: 'event'; t: number; id: string; level: string; kind2?: string; message: string } & { kind: 'event' };

const LIVE_FILTERS: Record<string, (i: FeedItem) => boolean> = {
  All: () => true,
  Orders: (i) => i.kind === 'cycle' && i.orders.length > 0,
  'Waiting / paused': (i) => i.kind === 'cycle' && ['WAITING', 'PAUSED', 'BLOCKED', 'ERROR'].includes(i.status),
  Deposits: (i) => i.kind === 'flow',
  System: (i) => i.kind === 'event',
};
const STATUS_TAG: Record<string, { label: string; cls: string; icon: string }> = {
  DONE: { label: 'Cycle done', cls: 'a-neutral', icon: '✓' },
  PAUSED: { label: 'Paused', cls: 'a-skip', icon: '⏸' },
  WAITING: { label: 'Waiting', cls: 'a-skip', icon: '…' },
  BLOCKED: { label: 'Blocked', cls: 'a-blocked', icon: '⛔' },
  ERROR: { label: 'Error', cls: 'a-blocked', icon: '!' },
  DISABLED: { label: 'Disabled', cls: 'a-blocked', icon: '⌀' },
};

export function LiveFeed({ a }: { a: LiveAcct }) {
  const [filter, setFilter] = useState('All');
  const feed = usePoll<{ items: FeedItem[] }>(`/api/live/${a.id}/feed`, 10_000);
  const items = (feed.data?.items ?? []).filter(LIVE_FILTERS[filter]).slice(0, 150);
  return (
    <section className="panel feed-panel">
      <div className="panel-head">
        <h2>Why did it decide that?</h2>
        <span className="muted small">scheduler cycles (identical idle cycles grouped), orders, deposits</span>
      </div>
      <div className="seg chips">
        {Object.keys(LIVE_FILTERS).map((k) => (
          <button key={k} className={k === filter ? 'on' : ''} onClick={() => setFilter(k)}>{k}</button>
        ))}
      </div>
      <ol className="feed">
        {!items.length && <li className="muted">Nothing yet. The scheduler reads the account every cycle.</li>}
        {items.map((it, i) => {
          if (it.kind === 'cycle') {
            const m = STATUS_TAG[it.status] ?? { label: it.status, cls: 'a-neutral', icon: '•' };
            return (
              <li key={`c${it.t}-${i}`} className="feed-item">
                <div className="feed-top">
                  {it.orders.length ? <ActionTag action={it.orders[0].side} /> : <span className={`tag ${m.cls}`}><span aria-hidden>{m.icon}</span> {m.label}</span>}
                  <span className="muted small right">{it.count > 1 ? `${it.count} cycles · ${time(new Date(it.t).toISOString())} → ${time(new Date(it.until).toISOString())}` : time(new Date(it.t).toISOString())}</span>
                </div>
                {it.waitingFor && <div className="reason">{it.waitingFor}</div>}
                {it.notes.map((n, k) => <div key={k} className="small">{n}</div>)}
                {it.planned.length > 0 && !it.orders.length && <div className="small muted">planned, not sent: {it.planned.join(' · ')}</div>}
                {it.orders.map((o) => (
                  <div key={o.id} className="small">
                    Order <b>{o.status}</b> · {o.purpose} {o.side} {o.executed_qty}/{o.quantity} BTC @ ≤ {o.price}{o.cumm_quote_qty ? ` · ${usd(o.cumm_quote_qty)} USDT` : ''}{o.fills ? ` · fee ${usd(o.fee_usdt, 4)} USDT` : ''} · <span className="mono">{o.client_order_id}</span>
                    {o.last_error && <span className="muted"> · {o.last_error}</span>}
                  </div>
                ))}
                {it.actualShare !== null && <div className="small muted">BTC share {pct(it.actualShare, 1)}{it.targetShare !== null ? ` → target ${pct(it.targetShare, 1)}` : ''}</div>}
              </li>
            );
          }
          if (it.kind === 'flow') {
            return (
              <li key={`f${it.id}`} className="feed-item">
                <div className="feed-top">
                  <span className={`tag ${it.amount > 0 ? 'a-buy' : 'a-sell'}`}>{it.amount > 0 ? '＋ Deposit' : '－ Withdrawal'}</span>
                  <span className="muted small right">{time(new Date(it.t).toISOString())}</span>
                </div>
                <div className="reason">{it.amount > 0 ? '+' : ''}{it.amount} {it.asset} ({usd(it.value_usdt)} USDT) · {it.source}{it.note ? ` · ${it.note}` : ''}</div>
              </li>
            );
          }
          const e = it as unknown as { id: string; t: number; level: string; kind: string; message: string } & { kind: string };
          return (
            <li key={`e${e.id}`} className={`feed-item sys lvl-${e.level}`}>
              <div className="feed-top"><span className="tag a-sys">⚙ event</span><span className="muted small right">{time(new Date(e.t).toISOString())}</span></div>
              <div className="reason">{e.message}</div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

type LiveFill = { id: string; side: 'BUY' | 'SELL'; price: number; filled_at: string; qty: number; quote_qty: number; commission: number; commission_asset: string; commission_usdt: number | null; client_order_id: string; purpose: string; reason: string | null; ladder_level: number | null };

export function LiveBtcChart({ a }: { a: LiveAcct }) {
  const candles = usePoll<Candle[]>('/api/candles?hours=336', 15_000);
  const fills = usePoll<LiveFill[]>(`/api/live/${a.id}/fills`, 15_000);
  const [sel, setSel] = useState<string | null>(null);
  const onSelect = useCallback((id: string | null) => setSel(id), []);
  const f = fills.data?.find((x) => x.id === sel) ?? null;
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>BTC/USDT · 1h (Binance)</h2>
        <span className="muted">Markers = this account's real {a.environment === 'production' ? '' : 'Testnet '}fills. Click a marked candle for details.</span>
      </div>
      <div className="chart-row">
        <div className="chart-main">
          <CandleChart candles={candles.data ?? []} fills={fills.data ?? []} onSelect={onSelect} />
        </div>
        <aside className="fill-detail">
          {!f && <p className="muted">{fills.data?.length ? 'Select a ▲/▼ marker.' : 'No fills yet on this account.'}</p>}
          {f && (
            <>
              <h3><ActionTag action={f.side} /> {a.environment === 'production' ? 'fill' : 'Testnet fill'}</h3>
              <div className="pos-grid">
                <span>Order</span><b className="mono">{f.client_order_id}</b>
                <span>Purpose</span><b>{f.purpose}{f.ladder_level ? ` L${f.ladder_level}` : ''}</b>
                <span>Time</span><b>{time(f.filled_at)}</b>
                <span>Quantity</span><b>{btc(f.qty)} BTC</b>
                <span>Price</span><b>{usd(f.price)}</b>
                <span>Quote</span><b>{usd(f.quote_qty)} USDT</b>
                <span>Fee</span><b>{f.commission_asset === 'BTC' ? `${f.commission.toFixed(8)} BTC` : `${usd(f.commission)} ${f.commission_asset}`} ({usd(f.commission_usdt, 4)} USDT)</b>
              </div>
              {f.reason && <p className="reason">{f.reason}</p>}
            </>
          )}
        </aside>
      </div>
    </section>
  );
}

export { liveColor, DASH, hours };
