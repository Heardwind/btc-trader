import { useState } from 'react';
import { usePoll } from './api';
import { ago, btc, DASH, pct, signedUsd, time, usd } from './format';
import { LiveBtcChart, LiveDoing, LiveFeed, liveColor, LiveWorth } from './live-view';
import { AccessLine, ConnectForm, ConnInfo, CredStatus, HoldingRow, HoldingsTable, operatorPost, SimulatorBanner, StrategyInfo, StrategyPicker, TradingAccess, useConnInfo } from './connect';

/* Live execution (docs/LIVE.md): separate from the paper portfolios. Controls (connect, start testnet, pause / resume /
   preflight) are accepted only from this machine. No saved credential ever reaches the browser. */

type Asset = { asset: string; free: number; locked: number; priceUsdt: number | null; valueUsdt: number | null; status: string; note?: string };
type Leg = { symbol: string; side: string; quantity: string; price: string; purpose: string; estNotionalUsdt: number; estFeeUsdt: number; why?: string };
type Order = { id: number; client_order_id: string; purpose: string; symbol: string; side: string; price: number; quantity: number; status: string; executed_qty: number | null; cumm_quote_qty: number | null; reason: string | null; last_error: string | null; created_at: string };
type Flow = { id: number; asset: string; amount: number; value_usdt: number | null; detected_at: string; source: string; note: string | null };
type Fill = { symbol: string; side: string; price: number; qty: number; quote_qty: number; commission: number; commission_asset: string; commission_usdt: number | null; traded_at: string };
type Account = {
  id: number; name: string; environment: 'sim' | 'testnet' | 'production'; strategyId: string; scope: string; allowlist: string[]; state: string;
  activatedAt: string | null; pauseReason: string | null; lastCycleAt: string | null; credentials: string; connection: CredStatus | null; productionGate: string | null;
  holdings: { rows: HoldingRow[] | null; syncedAt: string | null; stale: boolean; staleReason: string | null; error: string | null; errorAt: string | null; access: TradingAccess | null };
  limits: Record<string, unknown>;
  cycle: null | { at: string; status: string; waitingFor: string | null; notes: string[]; targetShare: number | null; actualShare: number | null; equityUsdt: number | null; asOfDailyClose: string | null; plan: { assets: Asset[]; legs: Leg[]; skipped: { reason: string; symbol?: string }[] } | null };
  now: { assets: (Asset & { qty: number })[]; equityUsdt: number | null; btcShare: number | null };
  performance: { equityUsdt: number | null; netContributionsUsdt: number; tradingPnlUsdt: number | null; timeWeightedReturn: number | null; feesUsdt: number; fills: number };
  strategy: StrategyInfo | null;
  lots: { id: number; level: number; status: string; entry_time: string; entry_price: number; qty_net: number; cost_usdt: number; sold_qty: number; proceeds_usdt: number; exit_time: string | null; exit_target_pct: number | null; realized_pnl: number | null; note: string | null }[];
  ladder: null | { reference: number | null; armed: boolean[]; decided_bar: string | null; pending: boolean };
  flows: Flow[]; orders: Order[]; conversions: Order[]; fills: Fill[]; missedIntervals: { started_at: string; n: string }[];
  preflight: null | { kind?: string; at: string; ok: boolean; problems: string[]; warnings: string[]; balances?: { BTC: { free: number; locked: number }; USDT: { free: number; locked: number } } };
};
type LiveOverview = { productionEnabled: boolean; cycleMs: number; lastTickAt: number | null; accounts: Account[] };


export function LiveSection() {
  const ov = usePoll<LiveOverview>('/api/live', 10_000);
  const conn = useConnInfo();
  const [connecting, setConnecting] = useState<null | { fixed?: { environment: 'testnet' | 'production'; name: string; strategyId: string } }>(null);
  const [sel, setSel] = useState<number | null>(null);
  const d = ov.data;
  const accts = d?.accounts ?? [];
  const a = accts.find((x) => x.id === sel) ?? accts.find((x) => x.state !== 'disabled') ?? accts[0];
  const refresh = () => {
    ov.reload();
    void conn.reload();
  };
  const freeEnv = (['testnet', 'production'] as const).some((e) => !accts.some((x) => x.environment === e && x.state !== 'disabled'));
  return (
    <>
      <div className="intro">
        <b>Live execution (real Binance Spot orders).</b> Separate from the paper portfolios above. One strategy per Binance account; deposits are detected from the balance and never counted as
        profit. Connecting only reads your Spot holdings; trading starts only with <b>Start trading</b>. Production orders additionally need{' '}
        <code>LIVE_PRODUCTION_ENABLED=true</code> on the server and, the first time, a typed confirmation (docs/LIVE.md).{' '}
        <b>Production trading right now: {d ? (d.productionEnabled ? 'ENABLED on this server' : 'switched off (no real order can be sent)') : DASH}.</b>
      </div>
      <SimulatorBanner info={conn.info} />
      {ov.error && <div className="alert">Live API: {ov.error}</div>}
      {connecting && conn.info && (
        <ConnectForm
          info={conn.info}
          fixed={connecting.fixed}
          onCancel={() => setConnecting(null)}
          onDone={() => {
            setConnecting(null);
            setSel(null);
            refresh();
            setTimeout(refresh, 2500); // the first read-only sync runs right after saving
          }}
        />
      )}
      {connecting && !conn.info && <div className="alert">Connection management is available only on this machine: {conn.error ?? 'loading…'}</div>}
      {d && !accts.length && !connecting && (
        <div className="panel empty-connect">
          <div>
            <b>No Binance account is connected.</b> Nothing is trading. A connection is saved paused and shows your Spot holdings; trading starts only when you press Start trading.
          </div>
          <button className="primary big" onClick={() => setConnecting({})}>Connect Binance</button>
        </div>
      )}
      {accts.length > 0 && (
        <nav className="tabs" aria-label="Live account">
          {accts.map((x) => {
            const pnl = x.performance.tradingPnlUsdt;
            const r = pnl !== null && x.performance.netContributionsUsdt > 0 ? pnl / x.performance.netContributionsUsdt : null;
            return (
              <button key={x.id} className={x.id === a?.id ? 'tab active' : 'tab'} onClick={() => setSel(x.id)}>
                <i className="dot" style={{ background: liveColor(x.id) }} />
                {x.name} <span className="muted small">{x.strategy?.tag ?? x.strategyId}</span>
                <span className={`status s-${x.state}`}>{x.environment === 'production' ? 'PRODUCTION' : x.environment} · {x.state}</span>
                <span className={pnl !== null && pnl < 0 ? 'neg' : 'pos'}>{pct(r, 2, true)}</span>
              </button>
            );
          })}
          {freeEnv && !connecting && <button className="tab" onClick={() => setConnecting({})}>+ Connect Binance</button>}
        </nav>
      )}
      {a && !connecting && (
        <>
          <ConnectionCard a={a} info={conn.info} onChanged={refresh} onReplace={() => setConnecting({ fixed: { environment: a.environment as 'testnet' | 'production', name: a.name, strategyId: a.strategyId } })} />
          <LiveWorth a={a} />
          <div className="grid-2">
            <LiveDoing a={a} />
            <LiveFeed a={a} />
          </div>
          <LiveBtcChart a={a} />
          <LiveAccountView a={a} />
        </>
      )}
    </>
  );
}

const ENV_LABEL = { production: 'Production', testnet: 'Spot Testnet', sim: 'Simulator' } as const;
const TRADING_LABEL: Record<string, string> = { active: 'Trading', paused: 'Paused', 'pause pending': 'Pause pending', disabled: 'Disabled', 'disable pending': 'Disable pending' };

type StartCheck = {
  available: boolean; blockers: string[]; environment: string; firstStart: boolean; phrase: string | null;
  strategy: { id: string; tag: string; name: string; kind: string; cadence: string } | null; scope: string; allowlist: string[];
  limits: { maxExposure: number; dailyLossLimitPct: number; maxSlippageBps: number; maxOrderUsdt: number | null }; lotUsdt: number | null; equityUsdt: number | null;
  convert: { asset: string; qty: number; valueUsdt: number | null; how: string }[]; untouched: string[];
  intendedOrders: { purpose: string; side: string; symbol: string; quantity: string; price: string; estNotionalUsdt: number }[]; checkedAt: string;
};

function connectionLabel(a: Account) {
  const c = a.connection;
  if (!c?.configured) return { text: 'Not connected', why: 'no credentials saved', good: false };
  if (c.conflict) return { text: 'Credential conflict', why: c.conflict, good: false };
  if (c.error) return { text: 'Not connected', why: c.error, good: false };
  const h = a.holdings;
  if (!h.syncedAt) return h.error ? { text: 'Not connected', why: h.error, good: false } : { text: 'Connecting', why: 'first read pending', good: false };
  if (h.error && h.errorAt && h.errorAt > h.syncedAt) return { text: 'Connected · read failing', why: h.error, good: false };
  return { text: 'Connected', why: '', good: true };
}

function ConnectionCard({ a, info, onChanged, onReplace }: { a: Account; info: ConnInfo | null; onChanged: () => void; onReplace: () => void }) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState<null | string>(null);
  const [picking, setPicking] = useState<string | null>(null);
  const [startCheck, setStartCheck] = useState<StartCheck | null>(null);
  const [phrase, setPhrase] = useState('');
  if (a.environment === 'sim') return null;
  const c = a.connection;
  const strat = a.strategy;
  const conn = connectionLabel(a);
  const h = a.holdings;
  const trading = TRADING_LABEL[a.state] ?? a.state;
  const canStop = a.state === 'active' || a.state === 'pause pending';
  const run = async (what: string, fn: () => Promise<void>) => {
    if (!info || busy) return;
    setBusy(what);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };
  const choose = () => run('strategy', async () => {
    await operatorPost(info!, `/api/live/connection/${a.id}/strategy`, { strategyId: picking });
    setPicking(null);
    setStartCheck(null);
    onChanged();
  });
  const refresh = () => run('refresh', async () => {
    const r = await operatorPost<{ ok: boolean; error?: string }>(info!, `/api/live/connection/${a.id}/refresh`, {});
    setMsg(r.ok ? { ok: true, text: 'Balances refreshed (read-only account read).' } : { ok: false, text: `Refresh failed: ${r.error}` });
    onChanged();
  });
  const openStart = () => run('check', async () => {
    setPhrase('');
    const r = await fetch(`/api/live/connection/${a.id}/start-check`, { cache: 'no-store' });
    const j = await r.json();
    if (!r.ok) throw new Error(j.message ?? `HTTP ${r.status}`);
    setStartCheck(j);
    onChanged(); // the check re-read the holdings
  });
  const confirmStart = () => run('start', async () => {
    await operatorPost(info!, `/api/live/connection/${a.id}/start`, startCheck?.phrase ? { confirm: phrase } : {});
    setStartCheck(null);
    setMsg({ ok: true, text: 'Trading started. The scheduler acts at its next cycle.' });
    onChanged();
  });
  const stop = () => run('stop', async () => {
    const r = await operatorPost<{ state: string }>(info!, `/api/live/connection/${a.id}/stop`, {});
    setMsg(r.state === 'paused'
      ? { ok: true, text: 'Paused: no new order can be dispatched. Holdings are untouched; earlier orders keep being reconciled.' }
      : { ok: false, text: 'Pause pending: an order dispatch granted before Stop may still reach Binance. It is reconciled, then the state becomes Paused.' });
    onChanged();
  });
  return (
    <div className="panel conn-card" aria-label="Binance connection">
      <div className="panel-head">
        <h2 className="conn-state" data-testid="conn-state">
          <span className={a.environment === 'production' ? 'neg' : ''}>{ENV_LABEL[a.environment]}</span> · <span className={conn.good ? 'pos' : 'neg'}>{conn.text}</span> ·{' '}
          <span className={`status s-${a.state}`}>{trading}</span>
        </h2>
        <span className="muted small">{a.name} · {c?.configured ? `${c.kind} key from the ${c.source === 'env-file' ? 'backend .env' : c.source}` : 'no key saved'}{conn.why ? ` · ${conn.why}` : ''}</span>
      </div>
      <div className="conn-grid">
        <div><div className="kpi-label">Strategy</div><div className="kpi-value">{strat ? strat.tag : a.strategyId} {strat && <span className={`verdict v-${strat.verdict}`} title={strat.verdictNote}>{strat.verdict}</span>}</div><div className="kpi-sub">{strat?.name.replace(new RegExp(`^${strat.tag} `), '')}</div></div>
        <div><div className="kpi-label">Trading</div><div className="kpi-value">{trading}</div><div className="kpi-sub">{a.state === 'paused' ? a.activatedAt ? 'stopped; Start trading resumes it' : 'never started' : a.state === 'active' ? 'the scheduler may send orders' : a.state === 'pause pending' ? 'waiting for an earlier dispatch to resolve' : ''}</div></div>
        <div><div className="kpi-label">Last successful sync</div><div className="kpi-value" data-testid="synced-at">{h.syncedAt ? ago(Date.now() - Date.parse(h.syncedAt)) : 'never'}</div><div className="kpi-sub">{h.syncedAt ? time(h.syncedAt) : ''}</div></div>
        <div><div className="kpi-label">Data</div><div className="kpi-value">{h.stale ? <span className="neg" data-testid="stale">stale</span> : <span className="pos" data-testid="fresh">current</span>}</div><div className="kpi-sub">{h.staleReason ?? 'read by the scheduler every cycle'}</div></div>
      </div>
      {c?.conflict && <div className="alert small">{c.conflict}</div>}

      <div className="holdings-head">
        <h3>Spot holdings <span className="muted small">this Binance account's Spot wallet: every nonzero balance, plus BTC and USDT. Funding, Earn, Margin and Futures wallets are not included.</span></h3>
        <button onClick={refresh} disabled={!info || !!busy}>{busy === 'refresh' ? 'Refreshing…' : 'Refresh balances'}</button>
      </div>
      <HoldingsTable rows={h.rows} />
      {h.stale && h.staleReason && <div className="small neg">Stale: {h.staleReason}</div>}
      <AccessLine access={h.access} />

      {picking !== null && info && (
        <div className="connect" style={{ maxWidth: 'none' }}>
          <StrategyPicker strategies={info.strategies} value={picking} onChange={setPicking} disabled={!!busy} />
          <div className="small muted">Selecting a strategy keeps the account paused; nothing is traded or converted. Trading starts only with Start trading. Open H4 lots of a previous ladder are released (their BTC stays and the new strategy manages it).</div>
          <div className="actions"><button className="primary" disabled={!!busy || picking === a.strategyId && a.state === 'paused'} onClick={choose}>Use this strategy (paused)</button></div>
        </div>
      )}

      {startCheck && (
        <div className={startCheck.available ? 'confirm-box' : 'alert'} aria-label="Start trading check">
          {!startCheck.available ? (
            <>
              <b>Start trading is unavailable</b> (checked {time(startCheck.checkedAt)}). Holdings stay visible; nothing was sent.
              <ul>{startCheck.blockers.map((b, i) => <li key={i}>{b}</li>)}</ul>
              <button onClick={() => setStartCheck(null)}>Close</button>
            </>
          ) : (
            <>
              <b>Start {ENV_LABEL[a.environment]} trading?</b>{' '}
              <span className="small muted">Checked {time(startCheck.checkedAt)}: credentials, key permissions{a.environment === 'production' ? ', LIVE_PRODUCTION_ENABLED' : ''} and account state.</span>
              <table className="data small">
                <tbody>
                  <tr><td>Strategy</td><td><b>{startCheck.strategy?.tag}</b> · {startCheck.strategy?.name} · decides {startCheck.strategy?.cadence}</td></tr>
                  <tr><td>Capital managed</td><td>{startCheck.scope === 'dedicated' ? 'the whole Spot account' : `only ${startCheck.allowlist.join(', ')}`}{startCheck.equityUsdt !== null ? ` · ≈ ${usd(startCheck.equityUsdt)} USDT of priced holdings` : ''}</td></tr>
                  <tr><td>Limits</td><td>BTC at most {pct(startCheck.limits.maxExposure, 0)} of managed equity · buys blocked after a {startCheck.limits.dailyLossLimitPct} % daily loss · limit price within {startCheck.limits.maxSlippageBps} bps{startCheck.limits.maxOrderUsdt !== null ? ` · at most ${startCheck.limits.maxOrderUsdt} USDT per order` : ' · no per-order cap'}{startCheck.lotUsdt !== null ? ` · ${startCheck.lotUsdt} USDT per lot` : ''}</td></tr>
                  <tr><td>May convert</td><td data-testid="convert-list">{startCheck.convert.length ? startCheck.convert.map((x) => `${x.asset} ${+x.qty.toFixed(8)} (≈ ${usd(x.valueUsdt)} USDT): ${x.how}`).join(' · ') : 'nothing: no existing asset will be converted'}</td></tr>
                  <tr><td>Left as is</td><td>{startCheck.untouched.length ? startCheck.untouched.join(' · ') : DASH}</td></tr>
                  <tr><td>Orders right now</td><td>{startCheck.intendedOrders.length ? startCheck.intendedOrders.map((o) => `${o.purpose}: ${o.side} ${o.quantity} ${o.symbol} @ ${o.price} (≈ ${usd(o.estNotionalUsdt)} USDT)`).join(' · ') : 'none planned at this moment; the strategy decides at its next close'}</td></tr>
                </tbody>
              </table>
              {startCheck.phrase && (
                <label className="field">Type <code>{startCheck.phrase}</code> to confirm the first production start
                  <input name="activation-phrase" value={phrase} onChange={(e) => setPhrase(e.target.value)} autoComplete="off" spellCheck={false} />
                </label>
              )}
              <div className="actions">
                <button className="primary" disabled={!!busy || (startCheck.phrase !== null && phrase !== startCheck.phrase)} onClick={confirmStart}>{busy === 'start' ? 'Starting…' : 'Confirm: start trading'}</button>
                <button onClick={() => setStartCheck(null)}>Cancel</button>
              </div>
            </>
          )}
        </div>
      )}

      <div className="actions">
        {a.state === 'paused' && !startCheck && <button className="primary" disabled={!info || !!busy} onClick={openStart}>{busy === 'check' ? 'Checking…' : 'Start trading'}</button>}
        {canStop && <button className="danger" disabled={!info || !!busy} onClick={stop}>{busy === 'stop' ? 'Stopping…' : 'Stop trading'}</button>}
        <button disabled={!info || !!busy} onClick={onReplace}>Replace credentials</button>
        <button disabled={!info || !!busy} onClick={() => setPicking(picking === null ? a.strategyId : null)}>{picking === null ? 'Change strategy' : 'Cancel strategy change'}</button>
      </div>
      {msg && <div className={msg.ok ? 'ok-box small' : 'alert small'} role="status">{msg.text}</div>}
    </div>
  );
}

function LiveAccountView({ a }: { a: Account }) {
  const c = a.cycle;
  const pending = a.state.endsWith(' pending');
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (what: 'preflight') => {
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
            Execution details · {a.name} <span className={`status s-${a.state}`}>{a.state}</span>
          </h2>
          <span className="muted small">
            {a.environment.toUpperCase()} · {a.strategy ? `${a.strategy.tag} · ${a.strategy.name.replace(new RegExp(`^${a.strategy.tag} `), '')}` : a.strategyId} · scope {a.scope}
            {a.scope === 'allowlist' ? ` (${a.allowlist.join(', ')})` : ' (whole account)'}
          </span>
        </div>
        <div className="muted small" style={{ marginTop: 8 }}>
          Keys: {a.credentials}. {a.productionGate ?? ''} Activated: {a.activatedAt ? time(a.activatedAt) : 'never'}. Last cycle: {a.lastCycleAt ? ago(Date.now() - Date.parse(a.lastCycleAt)) : 'never'}.
          {pending && <b> A previously granted order can still dispatch. Check the outstanding order below. </b>}
          {a.pauseReason && <b> {a.state === 'pause pending' ? 'Pause pending' : 'Pause reason'}: {a.pauseReason}.</b>}{' '}
          {a.environment !== 'sim' && <button onClick={() => act('preflight')}>Run read-only preflight</button>}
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

      {(a.strategy?.kind === 'ladder' || a.lots.length > 0) && (
        <div className="panel">
          <h3>Ladder lots {a.ladder?.reference ? <span className="muted small">reference R {a.ladder.reference.toFixed(2)} · armed {a.ladder.armed.map((x, i) => `L${i + 1} ${x ? 'yes' : 'no'}`).join(', ')}{a.ladder.decided_bar ? ` · last decided bar ${time(a.ladder.decided_bar)}` : ''}</span> : null}</h3>
          <table className="data small">
            <thead><tr><th>Lot</th><th>Status</th><th>Entry</th><th className="num">BTC (net)</th><th className="num">Cost USDT</th><th className="num">Sold</th><th className="num">P&amp;L</th><th>Note</th></tr></thead>
            <tbody>
              {a.lots.map((l) => (
                <tr key={l.id}><td>L{l.level} #{l.id}</td><td><span className="tag">{l.status}</span></td><td>{time(l.entry_time)} @ {l.entry_price.toFixed(2)}</td><td className="num">{l.qty_net.toFixed(8)}</td><td className="num">{l.cost_usdt.toFixed(2)}</td><td className="num">{l.sold_qty ? `${l.sold_qty.toFixed(8)} → ${l.proceeds_usdt.toFixed(2)} USDT` : DASH}</td><td className="num">{l.realized_pnl === null ? DASH : signedUsd(l.realized_pnl)}</td><td className="muted">{l.exit_target_pct !== null ? `target ${(l.exit_target_pct * 100).toFixed(0)} %` : ''} {l.note ?? ''}</td></tr>
              ))}
              {!a.lots.length && <tr><td colSpan={8} className="muted">no lot bought yet</td></tr>}
            </tbody>
          </table>
        </div>
      )}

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
