import { useEffect, useState } from 'react';

/* Binance connection management (docs/LIVE.md §5). Secrets live only in this form's memory until they are sent to the
   local server; they are never prefilled, never stored in the browser, and cleared after a save. The server writes them
   to its backend .env and only ever reports whether credentials are present. */

export type CredStatus = { environment: 'testnet' | 'production'; configured: boolean; kind: 'HMAC' | 'Ed25519' | null; source: string | null; conflict: string | null; error: string | null; variables: string[] };
export type StrategyInfo = { id: string; name: string; description: string; kind: 'position' | 'ladder'; tag: string; verdict: 'rejected' | 'passed' | 'pending'; verdictNote: string; cadence: string; params: Record<string, unknown> };
export type ConnInfo = { csrfToken: string; envFile: string; productionEnabled: boolean; testnetEndpoint: string; strategies: StrategyInfo[]; environments: Record<'testnet' | 'production', CredStatus> };

/** Strategy choice from the server's registry, with its research verdict (informational: any can be selected). */
export function StrategyPicker({ strategies, value, onChange, disabled }: { strategies: StrategyInfo[]; value: string; onChange: (id: string) => void; disabled?: boolean }) {
  return (
    <div className="strategies" role="radiogroup" aria-label="Strategy">
      {strategies.map((s) => (
        <label key={s.id} className={value === s.id ? 'env-opt on' : 'env-opt'}>
          <span>
            <input type="radio" name="strategy" value={s.id} checked={value === s.id} disabled={disabled} onChange={() => onChange(s.id)} /> <b>{s.tag}</b> · {s.name.replace(new RegExp(`^${s.tag} `), '')}{' '}
            <span className={`verdict v-${s.verdict}`} title={s.verdictNote}>{s.verdict === 'rejected' ? 'Rejected' : s.verdict === 'passed' ? 'Passed' : 'Pending'}</span>
          </span>
          <span className="muted small">{s.description}</span>
          <span className="small">Research: {s.verdictNote || 'not evaluated yet'}{s.verdict === 'rejected' ? ' (informational; it can still be selected)' : ''}</span>
          <span className="muted small mono">{s.id} · decides {s.cadence}{s.kind === 'ladder' ? ` · ${s.params.lotUsdt} USDT per lot` : ''}</span>
        </label>
      ))}
    </div>
  );
}

export function useConnInfo() {
  const [info, setInfo] = useState<ConnInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () =>
    fetch('/api/live/connection')
      .then(async (r) => (r.ok ? setInfo(await r.json()) : setError((await r.json().catch(() => ({}))).message ?? `HTTP ${r.status}`)))
      .catch((e) => setError(String(e.message ?? e)));
  useEffect(() => {
    void load();
  }, []);
  return { info, error, reload: load };
}

export async function operatorPost<T>(info: ConnInfo, path: string, body: unknown): Promise<T> {
  const send = (token: string) => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': token }, body: JSON.stringify(body), credentials: 'same-origin', cache: 'no-store' });
  let r = await send(info.csrfToken);
  let j = await r.json().catch(() => ({}));
  if (r.status === 403 && /CSRF/.test(j.message ?? '')) {
    // The server was restarted (a new per-process token): fetch the current token once and retry.
    const fresh = await fetch('/api/live/connection').then((x) => x.json()).catch(() => null);
    if (fresh?.csrfToken) {
      info.csrfToken = fresh.csrfToken;
      r = await send(fresh.csrfToken);
      j = await r.json().catch(() => ({}));
    }
  }
  if (!r.ok) throw new Error(j.message ?? `HTTP ${r.status}`);
  return j as T;
}

export type HoldingRow = { asset: string; free: string; locked: string; total: string };
export type TradingAccess = { canTrade: boolean; keyCanTrade: boolean | null; keyCanWithdraw: boolean | null; permissions: string[]; accountType: string; reasons: string[]; checkedAt: string };
type Check = { ok: boolean; problems: string[]; warnings: string[]; holdings: HoldingRow[] | null; access: TradingAccess | null; at?: string };

/** Every nonzero balance of the Binance Spot wallet, exactly as Binance reports it (decimal strings, no rounding). */
export function HoldingsTable({ rows, caption }: { rows: HoldingRow[] | null; caption?: string }) {
  return (
    <table className="data small holdings" aria-label="Spot holdings">
      {caption && <caption className="muted small">{caption}</caption>}
      <thead><tr><th>Asset</th><th className="num">Free</th><th className="num">Locked</th><th className="num">Total</th></tr></thead>
      <tbody>
        {(rows ?? []).map((r) => (
          <tr key={r.asset} data-asset={r.asset}><td><b>{r.asset}</b></td><td className="num mono">{r.free}</td><td className="num mono">{r.locked}</td><td className="num mono">{r.total}</td></tr>
        ))}
        {!rows && <tr><td colSpan={4} className="muted">not read yet</td></tr>}
      </tbody>
    </table>
  );
}

/** Whether this key can trade, as Binance reported it on the last read. Shown separately from the connection. */
export function AccessLine({ access }: { access: TradingAccess | null }) {
  if (!access) return null;
  return access.reasons.length ? (
    <div className="small warn-box" role="note"><b>View only: this key cannot start trading.</b> {access.reasons.join(' · ')}</div>
  ) : (
    <div className="small muted">Trading permission: Binance reports canTrade=true{access.keyCanTrade === true ? ' and the key has "Enable Spot & Margin Trading"' : ''}. Trading still starts only when you press Start trading.</div>
  );
}

export function SimulatorBanner({ info }: { info: ConnInfo | null }) {
  if (!info?.testnetEndpoint.startsWith('local simulator')) return null;
  return (
    <div className="sim-banner" role="note">
      <b>SIMULATOR PREVIEW.</b> Spot Testnet requests from this server go to a {info.testnetEndpoint}, not to Binance. Credentials saved here go to the disposable file <code>{info.envFile}</code>.
    </div>
  );
}

export function ConnectForm({ info, fixed, onDone, onCancel }: { info: ConnInfo; fixed?: { environment: 'testnet' | 'production'; name: string; strategyId: string }; onDone: () => void; onCancel: () => void }) {
  const [env, setEnv] = useState<'testnet' | 'production'>(fixed?.environment ?? 'testnet');
  const [kind, setKind] = useState<'HMAC' | 'Ed25519'>('HMAC');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [name, setName] = useState(fixed?.name ?? 'spot-testnet');
  const [strategy, setStrategy] = useState(fixed?.strategyId ?? info.strategies[0]?.id ?? '');
  const [busy, setBusy] = useState<null | 'test' | 'save'>(null);
  const [check, setCheck] = useState<Check | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const st = info.environments[env];
  const prod = env === 'production';
  const creds = () => ({ environment: env, kind, apiKey, ...(kind === 'HMAC' ? { apiSecret } : { privateKey }) });
  const complete = apiKey.trim() !== '' && (kind === 'HMAC' ? apiSecret.trim() !== '' : privateKey.trim() !== '');

  const test = async () => {
    setBusy('test');
    setMsg(null);
    setCheck(null);
    try {
      const r = await operatorPost<Check>(info, '/api/live/connection/test', creds());
      setCheck(r);
      setMsg({ ok: r.ok, text: r.ok ? 'Connection OK: signed read-only account check passed. Nothing was saved, no order was sent and nothing was converted.' : `Connection failed: ${r.problems.join(' · ')}` });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };
  const save = async () => {
    if (busy) return; // double clicks: the server is idempotent as well
    setBusy('save');
    setMsg(null);
    try {
      const r = await operatorPost<{ ok: boolean; problems?: string[]; created?: boolean; credentialsChanged?: boolean }>(info, '/api/live/connection/save', { ...creds(), name, strategyId: strategy });
      if (!r.ok) setMsg({ ok: false, text: `Not saved: ${(r.problems ?? []).join(' · ')}` });
      else {
        setApiSecret('');
        setPrivateKey('');
        setApiKey('');
        onDone();
      }
    } catch (e) {
      setMsg({ ok: false, text: `Not saved: ${(e as Error).message}` });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="panel connect" aria-label="Connect Binance">
      <div className="panel-head">
        <h2>{fixed ? 'Replace Binance credentials' : 'Connect Binance'}</h2>
        <span className="muted small">Saved to the server's backend .env only; the browser never sees them again.</span>
      </div>
      <form onSubmit={(e) => e.preventDefault()} autoComplete="off">
        <fieldset disabled={!!busy}>
          <legend>Environment</legend>
          <div className="env-choice">
            <label className={env === 'testnet' ? 'env-opt on' : 'env-opt'}>
              <input type="radio" name="env" checked={env === 'testnet'} disabled={!!fixed} onChange={() => setEnv('testnet')} /> <b>Spot Testnet</b>
              <span className="muted small">Test funds from testnet.binance.vision. Keys are created there, separate from your Binance account.</span>
            </label>
            <label className={env === 'production' ? 'env-opt on prod' : 'env-opt prod'}>
              <input type="radio" name="env" checked={prod} disabled={!!fixed} onChange={() => setEnv('production')} /> <b className="neg">PRODUCTION · real money</b>
              <span className="muted small">Saving stores the keys, creates a paused account and shows your Spot holdings. Nothing is traded or converted. Trading starts only with <b>Start trading</b>, which needs LIVE_PRODUCTION_ENABLED=true on the server and a typed confirmation the first time. Production trading is {info.productionEnabled ? 'ENABLED' : 'switched off'} on this server.</span>
            </label>
          </div>
          {st.configured && <div className="small">Saved {env} credentials: {st.kind}, from the {st.source}. Saving replaces them.</div>}
          {st.conflict && <div className="alert small">{st.conflict}</div>}
          {st.error && <div className="alert small">Saved {env} credentials are not usable: {st.error}</div>}

          <legend>Credentials</legend>
          <div className="row">
            <label>Type{' '}
              <select name="binance-kind" value={kind} onChange={(e) => setKind(e.target.value as 'HMAC' | 'Ed25519')}>
                <option value="HMAC">HMAC (API key + secret key)</option>
                <option value="Ed25519">Ed25519 (API key + private key)</option>
              </select>
            </label>
          </div>
          <label className="field">API key<input name="binance-api-key" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="off" spellCheck={false} /></label>
          {kind === 'HMAC' ? (
            <label className="field">API secret<input name="binance-api-secret" type="password" value={apiSecret} onChange={(e) => setApiSecret(e.target.value)} autoComplete="new-password" spellCheck={false} /></label>
          ) : (
            <label className="field">Ed25519 private key (PEM, write-only)
              <textarea name="binance-private-key" className="secret" rows={4} value={privateKey} onChange={(e) => setPrivateKey(e.target.value)} autoComplete="off" spellCheck={false} placeholder={'-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----'} />
            </label>
          )}

          <legend>Account</legend>
          <label className="field">Account label<input name="account-label" value={name} disabled={!!fixed} onChange={(e) => setName(e.target.value)} /></label>
          <legend>Strategy (one per account; saved paused)</legend>
          <StrategyPicker strategies={info.strategies} value={strategy} onChange={setStrategy} disabled={!!fixed} />

          <div className="actions">
            <button type="button" onClick={test} disabled={!complete}>{busy === 'test' ? 'Testing…' : 'Test connection'}</button>
            <button type="button" className="primary" onClick={save} disabled={!complete || !!st.conflict}>{busy === 'save' ? 'Saving…' : 'Save connection (paused)'}</button>
            <button type="button" onClick={onCancel}>Cancel</button>
          </div>
        </fieldset>
      </form>
      {msg && <div className={msg.ok ? 'ok-box small' : 'alert small'} role="status">{msg.text}</div>}
      {check?.ok && check.holdings && (
        <div className="small" aria-label="Checked holdings">
          <h3>Spot holdings <span className="muted small">read just now ({env === 'production' ? 'Production' : 'Spot Testnet'}); not saved</span></h3>
          <HoldingsTable rows={check.holdings} />
          <AccessLine access={check.access} />
          {check.warnings.filter((w) => !w.startsWith('connected for viewing')).length > 0 && <div className="muted">{check.warnings.filter((w) => !w.startsWith('connected for viewing')).join(' · ')}</div>}
        </div>
      )}
    </div>
  );
}
