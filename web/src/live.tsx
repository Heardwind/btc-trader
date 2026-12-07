import { useState } from 'react';
import { usePoll } from './api';
import { ago, btc, DASH, pct, signedUsd, time, usd } from './format';

/* Live execution (docs/LIVE.md): separate from the paper portfolios. Read-only except pause / resume / preflight,
   which the server accepts only from this machine. No credential ever reaches the browser. */

type Asset = { asset: string; free: number; locked: number; priceUsdt: number | null; valueUsdt: number | null; status: string; note?: string };
type Leg = { symbol: string; side: string; quantity: string; price: string; purpose: string; estNotionalUsdt: number; estFeeUsdt: number; why?: string };
type Order = { id: number; client_order_id: string; purpose: string; symbol: string; side: string; price: number; quantity: number; status: string; executed_qty: number | null; cumm_quote_qty: number | null; reason: string | null; last_error: string | null; created_at: string };
type Flow = { id: number; asset: string; amount: number; value_usdt: number | null; detected_at: string; source: string; note: string | null };
type Fill = { symbol: string; side: string; price: number; qty: number; quote_qty: number; commission: number; commission_asset: string; commission_usdt: number | null; traded_at: string };
type Account = {
  id: number; name: string; environment: 'sim' | 'testnet' | 'production'; strategyId: string; scope: string; allowlist: string[]; state: string;
  activatedAt: string | null; pauseReason: string | null; lastCycleAt: string | null; credentials: string; productionGate: string | null;
  cycle: null | { at: string; status: string; waitingFor: string | null; notes: string[]; targetShare: number | null; actualShare: number | null; equityUsdt: number | null; asOfDailyClose: string | null; plan: { assets: Asset[]; legs: Leg[]; skipped: { reason: string; symbol?: string }[] } | null };
  now: { assets: (Asset & { qty: number })[]; equityUsdt: number | null; btcShare: number | null };
  performance: { equityUsdt: number | null; netContributionsUsdt: number; tradingPnlUsdt: number | null; timeWeightedReturn: number | null; feesUsdt: number; fills: number };
  flows: Flow[]; orders: Order[]; conversions: Order[]; fills: Fill[]; missedIntervals: { started_at: string; n: string }[];
  preflight: null | { at: string; ok: boolean; problems: string[]; warnings: string[] };
};
type LiveOverview = { productionEnabled: boolean; cycleMs: number; lastTickAt: number | null; accounts: Account[] };

const STRAT: Record<string, string> = { 'trend_sma100d@1': 'H2 · 100-day SMA trend (all BTC or all USDT)', 'voltarget_50@1': 'H3 · 50 % volatility target (partial BTC)' };

export function LiveSection() {
  const ov = usePoll<LiveOverview>('/api/live', 10_000);
  const [sel, setSel] = useState<number | null>(null);
  const d = ov.data;
  const accts = d?.accounts ?? [];
  const a = accts.find((x) => x.id === sel) ?? accts.find((x) => x.state !== 'disabled') ?? accts[0];
  return (
    <>
      <div className="intro">
        <b>Live execution (real Binance Spot orders).</b> Separate from the paper portfolios above. One strategy per Binance account; deposits are detected from the balance and never counted as
        profit. Production trading needs two switches on the server: <code>LIVE_PRODUCTION_ENABLED=true</code> and a one-time typed activation (docs/LIVE.md).{' '}
        <b>Production right now: {d ? (d.productionEnabled ? 'ENABLED on this server' : 'disabled (no real order can be sent)') : DASH}.</b>
      </div>
      {ov.error && <div className="alert">Live API: {ov.error}</div>}
      {d && !accts.length && (
        <div className="panel">
          No live account exists yet. Nothing is trading. The steps to connect a dedicated Binance account (testnet first) are in <code>docs/LIVE.md</code>; the verified behaviour is shown by{' '}
          <code>node dist/verify/live-scenario.js</code>.
        </div>
      )}
      {accts.length > 0 && (
        <nav className="tabs" aria-label="Live account">
          {accts.map((x) => (
            <button key={x.id} className={x.id === a?.id ? 'tab active' : 'tab'} onClick={() => setSel(x.id)}>
              {x.name} <span className={`status s-${x.state}`}>{x.environment} · {x.state}</span>
            </button>
          ))}
        </nav>
      )}
      {a && <LiveAccountView a={a} />}
    </>
  );
}

function LiveAccountView({ a }: { a: Account }) {
  const c = a.cycle;
  const pending = a.state.endsWith(' pending');
  const p = a.performance;
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (what: 'pause' | 'resume' | 'preflight') => {
    setBusy(what);
    try {
      const r = await fetch(`/api/live/${a.id}/${what}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'paused from the dashboard' }) });
      if (!r.ok) setBusy(`${what} failed: ${(await r.json().catch(() => ({}))).message ?? r.status}`);
      else setBusy((await r.json()).state === 'pause pending' ? 'Pause pending: a previous dispatch grant is unresolved.' : null);
    } catch (e) {
      setBusy(`${what} failed: ${(e as Error).message}`);
    }
  };
  return (
    <>
      <div className="panel">
        <div className="panel-head">
          <h2>
            {a.name} <span className={`status s-${a.state}`}>{a.state}</span>
          </h2>
          <span className="muted small">
            {a.environment.toUpperCase()} · {STRAT[a.strategyId] ?? a.strategyId} · scope {a.scope}
            {a.scope === 'allowlist' ? ` (${a.allowlist.join(', ')})` : ' (whole account)'}
          </span>
        </div>
        <div className="cards">
          <Kpi label="Bot is waiting for" value={c?.status ?? DASH} sub={c ? c.waitingFor ?? 'nothing: the last cycle completed its orders' : a.state === 'disabled' ? 'activation' : 'its first cycle'} />
          <Kpi label="BTC share: now → target" value={`${pct(a.now.btcShare, 1)} → ${pct(c?.targetShare ?? null, 1)}`} sub={c?.asOfDailyClose ? `target from the ${time(c.asOfDailyClose)} daily close` : undefined} />
          <Kpi label="Managed equity" value={usd(p.equityUsdt)} sub={`net contributions ${usd(p.netContributionsUsdt)}`} />
          <Kpi label="Trading P&L (excl. deposits)" value={signedUsd(p.tradingPnlUsdt)} sub={`time-weighted return ${pct(p.timeWeightedReturn, 2, true)}`} />
          <Kpi label="Fees paid" value={usd(p.feesUsdt)} sub={`${p.fills} fill(s)`} />
        </div>
        <div className="muted small" style={{ marginTop: 8 }}>
          Keys: {a.credentials}. {a.productionGate ?? ''} Activated: {a.activatedAt ? time(a.activatedAt) : 'never'}. Last cycle: {a.lastCycleAt ? `${ago(Date.now() - Date.parse(a.lastCycleAt))} ago` : 'never'}.
          {pending && <b> A previously granted order can still dispatch. Check the outstanding order below. </b>}
          {a.pauseReason && <b> {a.state === 'pause pending' ? 'Pause pending' : 'Pause reason'}: {a.pauseReason}.</b>}{' '}
          {a.environment !== 'sim' && (
            <>
              {a.state === 'active' && <button onClick={() => act('pause')}>Pause</button>}
              {a.state === 'paused' && <button onClick={() => act('resume')}>Resume</button>} <button onClick={() => act('preflight')}>Run read-only preflight</button>
            </>
          )}
          {busy && (!busy.startsWith('Pause pending') || pending || a.state === 'active') && <span> {busy}</span>}
        </div>
        {a.preflight && (
          <div className="small" style={{ marginTop: 6 }}>
            Preflight {time(a.preflight.at)}: <b className={a.preflight.ok ? 'pos' : 'neg'}>{a.preflight.ok ? 'OK' : 'problems'}</b> {[...a.preflight.problems, ...a.preflight.warnings].join(' · ')}
          </div>
        )}
        {c?.notes?.length ? <div className="small muted">Last cycle notes: {c.notes.join(' · ')}</div> : null}
      </div>

      <div className="grid-2">
        <div className="panel">
          <h3>Balances on Binance <span className="muted small">after the last cycle's orders, at that cycle's prices</span></h3>
          <table className="data small">
            <thead><tr><th>Asset</th><th className="num">Quantity</th><th className="num">Value USDT</th><th>Handling</th></tr></thead>
            <tbody>
              {a.now.assets.map((x) => (
                <tr key={x.asset}>
                  <td>{x.asset}</td><td className="num">{+x.qty.toFixed(8)}</td><td className="num">{usd(x.valueUsdt)}</td>
                  <td><span className="tag">{x.status}</span> <span className="muted">{x.note}</span></td>
                </tr>
              ))}
              {!a.now.assets.length && <tr><td colSpan={4} className="muted">no balance yet — deposit USDT, BTC or USDC to the account</td></tr>}
            </tbody>
          </table>
          <h3>Last cycle's plan</h3>
          <table className="data small">
            <tbody>
              {(c?.plan?.legs ?? []).map((l, i) => (
                <tr key={i}><td>{l.purpose}</td><td>{l.side} {l.quantity} {l.symbol} @ {l.price}</td><td className="num">≈{usd(l.estNotionalUsdt)}</td><td className="muted">{l.why}</td></tr>
              ))}
              {(c?.plan?.skipped ?? []).map((s, i) => (
                <tr key={`s${i}`}><td>skipped</td><td colSpan={3} className="muted">{s.symbol ? `${s.symbol}: ` : ''}{s.reason}</td></tr>
              ))}
              {!c?.plan?.legs?.length && !c?.plan?.skipped?.length && <tr><td className="muted">nothing to do</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="panel">
          <h3>Deposits and other external flows</h3>
          <table className="data small">
            <thead><tr><th>Detected</th><th className="num">Amount</th><th className="num">USDT value</th><th>Note</th></tr></thead>
            <tbody>
              {a.flows.slice().reverse().map((f) => (
                <tr key={f.id}><td>{time(f.detected_at)}</td><td className="num">{f.amount > 0 ? '+' : ''}{f.amount} {f.asset}</td><td className="num">{usd(f.value_usdt)}</td><td className="muted">{f.source}{f.note ? ` · ${f.note}` : ''}</td></tr>
              ))}
              {!a.flows.length && <tr><td colSpan={4} className="muted">none yet</td></tr>}
            </tbody>
          </table>
          <h3>Missed intervals</h3>
          <div className="small muted">{a.missedIntervals.length ? a.missedIntervals.map((m) => m.n).join(' · ') : 'none'}</div>
        </div>
      </div>

      <div className="panel">
        <h3>Orders (conversions and strategy trades, newest first)</h3>
        <div className="table-scroll">
          <table className="data small">
            <thead><tr><th>Created</th><th>Client id</th><th>Purpose</th><th>Order</th><th>Status</th><th className="num">Executed</th><th className="num">Quote</th><th>Why / error</th></tr></thead>
            <tbody>
              {a.orders.map((o) => (
                <tr key={o.id}>
                  <td>{time(o.created_at)}</td><td className="mono">{o.client_order_id}</td><td>{o.purpose}</td><td>{o.side} {o.quantity} {o.symbol} @ {o.price}</td>
                  <td><span className={o.status === 'UNKNOWN' ? 'tag tag-warn' : 'tag'}>{o.status}</span></td>
                  <td className="num">{o.executed_qty ?? DASH}</td><td className="num">{o.cumm_quote_qty === null ? DASH : o.cumm_quote_qty.toFixed(2)}</td><td className="muted">{o.last_error ?? o.reason}</td>
                </tr>
              ))}
              {!a.orders.length && <tr><td colSpan={8} className="muted">no order sent</td></tr>}
            </tbody>
          </table>
        </div>
        <h3>Fills and fees</h3>
        <table className="data small">
          <thead><tr><th>Time</th><th>Fill</th><th className="num">Price</th><th className="num">Quote</th><th className="num">Fee</th></tr></thead>
          <tbody>
            {a.fills.map((f, i) => (
              <tr key={i}><td>{time(f.traded_at)}</td><td>{f.side} {btc(f.qty)} {f.symbol}</td><td className="num">{f.price.toFixed(2)}</td><td className="num">{f.quote_qty.toFixed(2)}</td><td className="num">{+f.commission.toPrecision(4)} {f.commission_asset} ({usd(f.commission_usdt, 4)})</td></tr>
            ))}
            {!a.fills.length && <tr><td colSpan={5} className="muted">none</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Kpi({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="card">
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
      {sub && <div className="kpi-sub">{sub}</div>}
    </div>
  );
}
