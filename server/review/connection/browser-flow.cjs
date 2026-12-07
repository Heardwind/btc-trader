#!/usr/bin/env node
/* End-to-end browser flow for Binance connection management, against the LOCAL SIMULATOR only.
 *
 * Starts the HTTP simulator and a preview backend (offline preload: no non-loopback connection is possible) with a
 * disposable .env and database, drives headless Chrome over the DevTools protocol through the real dashboard, restarts
 * the backend several times, and saves screenshots. Never reads or writes the project's .env.
 *
 *   node review/connection/browser-flow.cjs PREVIEW_DIR SCREENSHOT_DIR
 *   (PREVIEW_DIR prepared by make-preview-env.cjs; its DATABASE_URL must name a disposable *_test database)
 */
const { spawn } = require('child_process');
const { readFileSync, writeFileSync, mkdirSync, statSync, openSync } = require('fs');
const { createHash } = require('crypto');
const { join, resolve } = require('path');
const { parseEnv } = require('util');
const { Pool } = require('pg');

const [DIR, SHOTS] = process.argv.slice(2).map((p) => resolve(p));
const ENVF = join(DIR, '.env');
const env0 = parseEnv(readFileSync(ENVF, 'utf8'));
const PORT = Number(env0.PORT);
const SIM = env0.LIVE_TESTNET_BASE_URL;
const BASE = `http://127.0.0.1:${PORT}`;
const CRED = JSON.parse(readFileSync(join(DIR, 'driver-credentials.json'), 'utf8'));
const SECRETS = [CRED.valid.secret, CRED.empty.secret, CRED.invalid.secret, CRED.ed.privateKeyPem.split('\n')[1]];
if (!/_test$/.test(new URL(env0.DATABASE_URL).pathname)) throw new Error('disposable *_test database only');
const pool = new Pool({ connectionString: env0.DATABASE_URL });
const SERVER = resolve(__dirname, '../..');
mkdirSync(SHOTS, { recursive: true });
const checks = [];
const log = (...a) => console.log(...a);
const check = (name, ok, detail) => {
  checks.push({ name, ok: !!ok });
  log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${ok ? '' : ` :: ${JSON.stringify(detail)?.slice(0, 500)}`}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const envText = () => readFileSync(ENVF, 'utf8');
const nonTestnet = (t) => t.split('\n').filter((l) => !/^BINANCE_TESTNET_/.test(l) && !/^# Binance Spot Testnet credentials/.test(l) && l !== '').join('\n');
const simStats = async () => (await fetch(`${SIM}/__sim/stats`)).json();

// ------------------------------------------------------------------------------------- processes
let backend = null;
let backendN = 0;
async function waitHttp(url, ms = 60000) {
  const t = Date.now();
  for (;;) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    if (Date.now() - t > ms) throw new Error(`timeout waiting for ${url}`);
    await sleep(300);
  }
}
async function startBackend(extraEnv = {}) {
  backendN++;
  const out = openSync(join(DIR, `backend-${backendN}.log`), 'w');
  // A clean process environment: only what the preview .env provides (plus PATH/HOME), unless a test adds a variable.
  backend = spawn(process.execPath, ['-r', join(__dirname, 'offline-preload.cjs'), `--env-file=${ENVF}`, 'dist/main.js'], { cwd: SERVER, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...extraEnv }, stdio: ['ignore', out, out] });
  await waitHttp(`${BASE}/api/live`);
  log(`backend #${backendN} up (pid ${backend.pid})`);
}
async function stopBackend() {
  if (!backend) return;
  const p = backend;
  backend = null;
  const gone = new Promise((r) => p.once('exit', r));
  p.kill('SIGTERM');
  await Promise.race([gone, sleep(10000).then(() => p.kill('SIGKILL'))]);
  log('backend stopped');
}
async function restartBackend(extraEnv) {
  await stopBackend();
  await startBackend(extraEnv);
}

// ------------------------------------------------------------------------------------- chrome / CDP
let chrome, cdp;
async function startChrome() {
  chrome = spawn('google-chrome', ['--headless=new', '--remote-debugging-port=9333', `--user-data-dir=${join(DIR, 'chrome-profile')}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' });
  await waitHttp('http://127.0.0.1:9333/json/version', 20000);
  const list = await (await fetch('http://127.0.0.1:9333/json/list')).json();
  const ws = new WebSocket(list.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) {
      const { res, rej } = pending.get(d.id);
      pending.delete(d.id);
      d.error ? rej(new Error(d.error.message)) : res(d.result);
    }
  };
  cdp = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id;
    pending.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  await cdp('Page.enable');
  await cdp('Runtime.enable');
}
async function ev(expr) {
  const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
}
const H = `
window.__h = {
  btn: (t) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim().includes(t)),
  click: (t) => { const b = window.__h.btn(t); if (!b || b.disabled) return false; b.click(); return true; },
  set: (name, v) => { const el = document.querySelector('[name="' + name + '"]'); if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); return true; },
  text: () => document.body.innerText,
};`;
async function waitFor(expr, ms = 20000, what = expr) {
  const t = Date.now();
  for (;;) {
    try {
      if (await ev(expr)) return true;
    } catch {}
    if (Date.now() - t > ms) throw new Error(`timeout: ${what}`);
    await sleep(250);
  }
}
async function openLive() {
  await cdp('Page.navigate', { url: `${BASE}/` });
  await waitFor(`document.readyState === 'complete' && !!document.querySelector('[role=tab]')`);
  await ev(H);
  await ev(`[...document.querySelectorAll('[role=tab]')].find((b) => b.textContent.includes('Live (Binance Spot)')).click()`);
  await waitFor(`document.body.innerText.includes('Production right now')`);
  await ev(H);
}
async function shot(name) {
  await sleep(400);
  const m = await cdp('Page.getLayoutMetrics');
  const h = Math.min(Math.ceil(m.cssContentSize.height), 3200);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1400, height: h, deviceScaleFactor: 1, mobile: false });
  const r = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  await cdp('Emulation.clearDeviceMetricsOverride');
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(r.data, 'base64'));
  log(`screenshot ${name}.png`);
}
const q = (sql, p) => pool.query(sql, p).then((r) => r.rows);
const cardText = () => ev(`(document.querySelector('[aria-label="Binance connection"]') || {}).innerText || ''`);

// ------------------------------------------------------------------------------------- flow
(async () => {
  const prod0 = nonTestnet(envText());
  const simCreds = readFileSync(join(DIR, 'sim-credentials.json'), 'utf8');
  await new Promise((r) => {
    const s = spawn(process.execPath, [join(SERVER, 'review/binance-sim-http.cjs')], { env: { PATH: process.env.PATH, SIM_PORT: new URL(SIM).port, SIM_CREDENTIALS: join(DIR, 'sim-credentials.json'), SIM_BTC_PRICE: process.env.SIM_BTC_PRICE ?? '60000' }, stdio: ['ignore', 'pipe', 'inherit'] });
    s.stdout.once('data', r);
    process.on('exit', () => s.kill());
  });
  await startBackend();
  await startChrome();

  // 1. Empty state
  await openLive();
  await waitFor(`!!window.__h.btn('Connect Binance')`);
  check('empty state shows a visible "Connect Binance" button and says nothing is trading', await ev(`window.__h.text().includes('No Binance account is connected') && !!window.__h.btn('Connect Binance')`));
  await shot('01-empty-state');

  // 2. Form
  await ev(`window.__h.click('Connect Binance')`);
  await waitFor(`!!document.querySelector('[name="binance-api-key"]')`);
  const form = await ev(`({ testnetDefault: document.querySelectorAll('input[name=env]')[0].checked, prodLabel: window.__h.text().includes('PRODUCTION · real money'),
      hmac: !!document.querySelector('[name="binance-api-secret"]') && document.querySelector('[name="binance-api-secret"]').type === 'password',
      strategies: [...document.querySelectorAll('input[name=strategy]')].map((x) => x.value), rejected: (window.__h.text().match(/Rejected/g) || []).length, passed: window.__h.text().includes('Passed'),
      emptySecret: document.querySelector('[name="binance-api-secret"]').value === '' })`);
  check('form defaults to Spot Testnet, labels Production separately, HMAC secret is a password field, secret not prefilled', form.testnetDefault && form.prodLabel && form.hmac && form.emptySecret, form);
  const api = await (await fetch(`${BASE}/api/live/connection`)).json();
  check('strategy selector lists exactly the registry (6 Spot strategies) with verdicts', JSON.stringify(form.strategies) === JSON.stringify(api.strategies.map((s) => s.id)) && form.strategies.length === 6 && form.rejected >= 5 && form.passed, { form, api: api.strategies.map((s) => `${s.id}:${s.verdict}`) });
  await ev(`window.__h.set('binance-kind', 'Ed25519') || (() => { const s = document.querySelector('select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'Ed25519'); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor(`!!document.querySelector('[name="binance-private-key"]')`);
  check('Ed25519 shows API key + a write-only multiline private-key field', await ev(`document.querySelector('[name="binance-private-key"]').tagName === 'TEXTAREA' && !document.querySelector('[name="binance-api-secret"]')`));
  await shot('02-form-ed25519');
  await ev(`(() => { const s = document.querySelector('select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'HMAC'); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor(`!!document.querySelector('[name="binance-api-secret"]')`);

  // 3. Invalid credentials
  const envBefore = sha(envText());
  await ev(`window.__h.set('binance-api-key', ${JSON.stringify(CRED.invalid.apiKey)}); window.__h.set('binance-api-secret', ${JSON.stringify(CRED.invalid.secret)})`);
  await ev(`window.__h.click('Test connection')`);
  await waitFor(`window.__h.text().includes('Connection failed')`);
  check('invalid credentials: "Connection failed", Binance-style -2015 shown', await ev(`window.__h.text().includes('-2015')`));
  await shot('03-invalid-credentials');

  // 4. Valid Testnet check (read-only, nothing persisted)
  await ev(`window.__h.set('binance-api-key', ${JSON.stringify(CRED.valid.apiKey)}); window.__h.set('binance-api-secret', ${JSON.stringify(CRED.valid.secret)})`);
  await ev(`window.__h.click('Test connection')`);
  await waitFor(`window.__h.text().includes('Connection OK')`);
  check('valid credentials: signed read-only check OK, balances shown', await ev(`window.__h.text().includes('Balances seen: 0.002 BTC, 500 USDT')`));
  check('test connection persisted nothing (.env unchanged, no account)', sha(envText()) === envBefore && (await q('SELECT count(*)::int n FROM live_accounts'))[0].n === 0);
  await shot('04-test-ok');

  // 5. Save (double click) with H3, paused
  await ev(`document.querySelector('input[name=strategy][value="voltarget_50@1"]').click()`);
  await ev(`window.__h.set('account-label', 'spot-testnet')`);
  await ev(`(() => { const b = window.__h.btn('Save connection'); b.click(); b.click(); })()`);
  await waitFor(`!!document.querySelector('[aria-label="Binance connection"]')`, 30000, 'connection card');
  const accts = await q('SELECT name, environment, strategy_id, state, activated_at FROM live_accounts');
  check('double-clicked save created exactly one account, PAUSED, never activated, strategy H3', accts.length === 1 && accts[0].state === 'paused' && !accts[0].activated_at && accts[0].strategy_id === 'voltarget_50@1', accts);
  const saved = parseEnv(envText());
  check('credentials stored as BINANCE_TESTNET_* values in the backend .env', saved.BINANCE_TESTNET_API_KEY === CRED.valid.apiKey && saved.BINANCE_TESTNET_API_SECRET === CRED.valid.secret);
  check('Production credentials, LIVE_PRODUCTION_ENABLED and every other line untouched', nonTestnet(envText()) === prod0 && saved.LIVE_PRODUCTION_ENABLED === 'false', { before: prod0.length, after: nonTestnet(envText()).length });
  check('.env mode is 600', (statSync(ENVF).mode & 0o777) === 0o600);
  check('form secret fields are gone from the page after saving', !(await ev(`!!document.querySelector('[name="binance-api-secret"]')`)));
  await waitFor(`(document.querySelector('[aria-label="Binance connection"]') || {}).innerText.includes('reconciled ledger')`, 40000, 'first sync');
  await shot('05-connected-dashboard');
  const card1 = await cardText();
  check('dashboard shows environment, connected, strategy, BTC/USDT balances, last sync, trading state', /Spot Testnet/.test(card1) && /connected/.test(card1) && /H3/.test(card1) && /0\.002/.test(card1) && /500/.test(card1) && /ago/.test(card1) && /paused/.test(card1), card1);

  // 6. Reload, restart backend
  await openLive();
  await waitFor(`!!document.querySelector('[aria-label="Binance connection"]')`);
  check('after reload: the saved connection is shown', /connected/.test(await cardText()));
  await restartBackend();
  await openLive();
  await waitFor(`!!document.querySelector('[aria-label="Binance connection"]') && document.querySelector('[aria-label="Binance connection"]').innerText.includes('reconciled ledger')`);
  const st = (await (await fetch(`${BASE}/api/live/connection`)).json()).environments.testnet;
  check('after backend restart: credentials loaded from the backend .env, connection and balances shown', st.configured && st.source === 'env-file' && !st.conflict && /0\.002/.test(await cardText()) && /500/.test(await cardText()), st);
  await shot('06-after-backend-restart');
  check('no order was submitted to the simulator during setup', (await simStats()).orderSubmissions === 0, await simStats());

  // 7. Every strategy: select -> reload -> restart -> the scheduler runs it (paused: decision computed, nothing sent)
  const perStrategy = [];
  for (const s of api.strategies) {
    await waitFor(`!!window.__h.btn('Change strategy')`);
    await ev(`window.__h.click('Change strategy')`);
    await waitFor(`!!document.querySelector('[aria-label="Binance connection"] input[name=strategy]')`);
    await ev(`document.querySelector('[aria-label="Binance connection"] input[name=strategy][value="${s.id}"]').click()`);
    const used = await ev(`window.__h.click('Use this strategy (paused)')`);
    await waitFor(`!window.__h.btn('Cancel strategy change')`, 15000, 'strategy change applied');
    await openLive();
    await waitFor(`(document.querySelector('[aria-label="Binance connection"]') || {}).innerText.includes(${JSON.stringify(s.tag)})`);
    const t0 = new Date();
    await restartBackend();
    await openLive();
    await waitFor(`(document.querySelector('[aria-label="Binance connection"]') || {}).innerText.includes(${JSON.stringify(s.tag)})`);
    // the scheduler's first cycle after the restart, under this strategy
    let cyc;
    for (let i = 0; i < 80 && !cyc; i++) {
      cyc = (await q(`SELECT status, waiting_for, notes, plan FROM live_cycles WHERE started_at > $1 AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1`, [t0]))[0];
      if (!cyc) await sleep(500);
    }
    const row = (await q('SELECT strategy_id, state FROM live_accounts'))[0];
    const legs = (cyc?.plan?.legs ?? []).map((l) => `${l.purpose} ${l.side} ${l.quantity} @ ${l.price}`);
    const r = { strategy: s.id, tag: s.tag, verdict: s.verdict, selected: used, stored: row.strategy_id, state: row.state, cycle: cyc?.status, waitingFor: cyc?.waiting_for, planned: legs, notes: (cyc?.notes ?? []).filter((n) => !/missed interval/.test(n)) };
    perStrategy.push(r);
    check(`${s.tag} (${s.id}): selected in the browser, survives reload and restart, scheduler ran it paused`, used && row.strategy_id === s.id && row.state === 'paused' && cyc?.status === 'PAUSED', r);
    if (s.id === 'ladder_fixed2@1') {
      await shot('07-h4a-selected-small-balance');
      check('H4-A on 500 USDT: waiting reason shows the 1,000 USDT lot requirement', /1000 USDT free for a lot/.test(cyc?.waiting_for ?? '') || /1000 USDT free for a lot/.test(JSON.stringify(cyc?.notes ?? [])) || /only 500\.00 USDT free/.test(JSON.stringify(cyc)), cyc);
    }
  }
  writeFileSync(join(SHOTS, 'per-strategy.json'), JSON.stringify(perStrategy, null, 1));
  check('still no order submitted after selecting every strategy (account paused throughout)', (await simStats()).orderSubmissions === 0, await simStats());

  // 8. API-level checks from the page (same origin + CSRF): Ed25519 and a zero-balance key; and refusals.
  const pageCheck = await ev(`(async () => {
    const info = await (await fetch('/api/live/connection')).json();
    const post = (p, b, h = {}) => fetch(p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': info.csrfToken, ...h }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, body: await r.json() }));
    const ed = await post('/api/live/connection/test', { environment: 'testnet', kind: 'Ed25519', apiKey: ${JSON.stringify(CRED.ed.apiKey)}, privateKey: ${JSON.stringify(CRED.ed.privateKeyPem)} });
    const zero = await post('/api/live/connection/test', { environment: 'testnet', kind: 'HMAC', apiKey: ${JSON.stringify(CRED.empty.apiKey)}, apiSecret: ${JSON.stringify(CRED.empty.secret)} });
    const noToken = await fetch('/api/live/connection/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.status);
    return { ed: { status: ed.status, ok: ed.body.ok, usdt: ed.body.balances && ed.body.balances.USDT.free }, zero: { ok: zero.body.ok, btc: zero.body.balances && zero.body.balances.BTC.free, usdt: zero.body.balances && zero.body.balances.USDT.free }, noToken };
  })()`);
  check('Ed25519 credentials pass the signed check (PEM key, base64 signature verified by the simulator)', pageCheck.ed.ok && pageCheck.ed.usdt === 1500, pageCheck);
  check('a zero-balance account passes the check (zero balance is valid)', pageCheck.zero.ok && pageCheck.zero.btc === 0 && pageCheck.zero.usdt === 0, pageCheck);
  check('POST without the CSRF token is refused (403)', pageCheck.noToken === 403, pageCheck);
  const tok = (await (await fetch(`${BASE}/api/live/connection`)).json()).csrfToken;
  const cross = await fetch(`${BASE}/api/live/connection/test`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': tok, origin: 'http://evil.example' }, body: '{}' });
  check('cross-origin POST refused (403)', cross.status === 403);
  const rebind = await new Promise((res) => {
    require('http').get({ host: '127.0.0.1', port: PORT, path: '/api/live/connection', headers: { host: 'evil.example' } }, (r) => res(r.statusCode));
  });
  check('DNS-rebinding Host header refused (403)', rebind === 403);
  const bodies = (await (await fetch(`${BASE}/api/live`)).text()) + (await (await fetch(`${BASE}/api/live/connection`)).text());
  const logs = Array.from({ length: backendN }, (_, i) => readFileSync(join(DIR, `backend-${i + 1}.log`), 'utf8')).join('\n');
  check('no saved secret appears in any API response or backend log', SECRETS.every((x) => !bodies.includes(x) && !logs.includes(x)));
  check('credential replacement while an order is unresolved is refused', await (async () => {
    const id = (await q('SELECT id FROM live_accounts'))[0].id;
    await q(`INSERT INTO live_orders (account_id, client_order_id, purpose, symbol, side, type, status) VALUES ($1,'probe-unresolved','rebalance','BTCUSDT','BUY','LIMIT','UNKNOWN')`, [id]);
    const sname = (await q('SELECT name, strategy_id FROM live_accounts'))[0];
    const r = await ev(`(async () => { const info = await (await fetch('/api/live/connection')).json();
      const r = await fetch('/api/live/connection/save', { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': info.csrfToken }, body: JSON.stringify({ environment: 'testnet', kind: 'HMAC', apiKey: ${JSON.stringify(CRED.empty.apiKey)}, apiSecret: ${JSON.stringify(CRED.empty.secret)}, name: '${sname.name}', strategyId: '${sname.strategy_id}' }) });
      return { status: r.status, body: await r.json() }; })()`);
    await q(`DELETE FROM live_orders WHERE client_order_id='probe-unresolved'`);
    log('  refusal:', r.body.message);
    return r.status === 409 && /reconciliation/.test(r.body.message) && parseEnv(envText()).BINANCE_TESTNET_API_KEY === CRED.valid.apiKey;
  })());

  // 9. Process-environment override: surfaced as a conflict, save refused.
  await restartBackend({ BINANCE_TESTNET_API_KEY: 'SHELLOVERRIDE000000000000000000001' });
  await openLive();
  await waitFor(`!!document.querySelector('[aria-label="Binance connection"]')`);
  const st2 = (await (await fetch(`${BASE}/api/live/connection`)).json()).environments.testnet;
  check('process-environment override reported as a conflict (not a silent rotation)', /process environment/.test(st2.conflict ?? '') && st2.source === 'process-environment', st2);
  await shot('08-process-env-conflict');
  await restartBackend();
  await openLive();

  // 10. The separate Start action (after all setup checks): first order reaches the simulator; then Pause again.
  await ev(`window.__h.click('Change strategy')`);
  await waitFor(`!!document.querySelector('[aria-label="Binance connection"] input[name=strategy]')`);
  await ev(`document.querySelector('[aria-label="Binance connection"] input[name=strategy][value="voltarget_50@1"]').click()`);
  await ev(`window.__h.click('Use this strategy (paused)')`);
  await openLive();
  await waitFor(`!!window.__h.btn('Start Testnet trading')`);
  const subsBefore = (await simStats()).orderSubmissions;
  await ev(`window.__h.click('Start Testnet trading')`);
  for (let i = 0; i < 60 && (await simStats()).orderSubmissions === subsBefore; i++) await sleep(500);
  const afterStart = await q(`SELECT client_order_id, side, status, executed_qty FROM live_orders ORDER BY id`);
  check('"Start Testnet trading" activates through the engine; the scheduler sends H3\'s order to the simulator', (await simStats()).orderSubmissions > subsBefore && afterStart.some((o) => o.status === 'FILLED'), afterStart);
  await openLive();
  await waitFor(`(document.querySelector('[aria-label="Binance connection"]') || {}).innerText.includes('active')`);
  await shot('09-testnet-trading-started');
  await ev(`window.__h.click('Pause')`);
  await waitFor(`(async () => (await (await fetch('/api/live')).json()).accounts[0].state === 'paused')()`);
  log('paused again');
  const prodAcc = (await q(`SELECT count(*)::int n FROM live_accounts WHERE environment='production'`))[0].n;
  check('production untouched: no production account, LIVE_PRODUCTION_ENABLED=false, production lines identical', prodAcc === 0 && nonTestnet(envText()) === prod0 && (await (await fetch(`${BASE}/api/live`)).json()).productionEnabled === false);

  const failed = checks.filter((c) => !c.ok).length;
  log(`\nsimulator stats: ${JSON.stringify(await simStats())}`);
  log(`${checks.length} checks, ${failed} failed`);
  await stopBackend();
  chrome.kill();
  await pool.end();
  process.exit(failed ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  try { await shot('99-failure'); } catch {}
  await stopBackend();
  chrome?.kill();
  process.exit(2);
});
