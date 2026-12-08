#!/usr/bin/env node
/* Browser flow for "connect once, see every Spot holding, Start / Stop explicitly", against the LOCAL SIMULATOR only.
 *
 * connect (read-only key) -> see all balances -> save paused -> Start unavailable (why) -> reload + restart -> replace
 * with a trading key -> select a strategy -> refresh -> reload + restart -> Start (confirmation) -> Stop -> refresh while
 * paused. Asserts zero order submissions before Start and zero new dispatches after the confirmed Stop.
 *
 * Headless Chrome over the DevTools protocol drives the real dashboard served by a preview backend that cannot open any
 * non-loopback connection (offline preload). Disposable .env and *_test database only; never the project's .env.
 *
 *   node review/connection/holdings-flow.cjs PREVIEW_DIR SCREENSHOT_DIR
 */
const { spawn } = require('child_process');
const { readFileSync, writeFileSync, mkdirSync, openSync } = require('fs');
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
if (!/_test$/.test(new URL(env0.DATABASE_URL).pathname)) throw new Error('disposable *_test database only');
if (env0.LIVE_PRODUCTION_ENABLED !== 'false') throw new Error('the preview must keep LIVE_PRODUCTION_ENABLED=false');
const pool = new Pool({ connectionString: env0.DATABASE_URL });
const SERVER = resolve(__dirname, '../..');
mkdirSync(SHOTS, { recursive: true });
const checks = [];
const log = (...a) => console.log(...a);
const check = (name, ok, detail) => {
  checks.push({ name, ok: !!ok });
  log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${ok ? '' : ` :: ${JSON.stringify(detail)?.slice(0, 700)}`}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const simStats = async () => (await fetch(`${SIM}/__sim/stats`)).json();
const submissions = async () => (await simStats()).orderSubmissions;
const q = (sql, p) => pool.query(sql, p).then((r) => r.rows);
const prodLines = (t) => t.split('\n').filter((l) => /^BINANCE_PRODUCTION_|^LIVE_PRODUCTION_ENABLED/.test(l)).join('\n');
const prod0 = prodLines(readFileSync(ENVF, 'utf8'));

// ------------------------------------------------------------------------------------- processes
let backend = null;
let backendN = 0;
async function waitHttp(url, ms = 60000) {
  const t = Date.now();
  for (;;) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    if (Date.now() - t > ms) throw new Error(`timeout waiting for ${url}`);
    await sleep(300);
  }
}
async function startBackend() {
  backendN++;
  const out = openSync(join(DIR, `flow-backend-${backendN}.log`), 'w');
  backend = spawn(process.execPath, ['-r', join(__dirname, 'offline-preload.cjs'), `--env-file=${ENVF}`, 'dist/main.js'], { cwd: SERVER, env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdio: ['ignore', out, out] });
  await waitHttp(`${BASE}/api/live`);
  log(`backend #${backendN} up`);
}
async function stopBackend() {
  if (!backend) return;
  const p = backend;
  backend = null;
  const gone = new Promise((r) => p.once('exit', r));
  p.kill('SIGTERM');
  await Promise.race([gone, sleep(10000).then(() => p.kill('SIGKILL'))]);
}
async function restartBackend() {
  await stopBackend();
  await startBackend();
}

// ------------------------------------------------------------------------------------- chrome / CDP
let chrome, cdp;
async function startChrome() {
  chrome = spawn('google-chrome', ['--headless=new', '--remote-debugging-port=9334', `--user-data-dir=${join(DIR, 'flow-chrome')}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' });
  await waitHttp('http://127.0.0.1:9334/json/version', 20000);
  const list = await (await fetch('http://127.0.0.1:9334/json/list')).json();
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
  btn: (t) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === t || b.textContent.trim().startsWith(t)),
  click: (t) => { const b = window.__h.btn(t); if (!b || b.disabled) return false; b.click(); return true; },
  set: (name, v) => { const el = document.querySelector('[name="' + name + '"]'); if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); return true; },
  card: () => (document.querySelector('[aria-label="Binance connection"]') || {}).innerText || '',
  state: () => (document.querySelector('[data-testid=conn-state]') || {}).innerText || '',
  rows: (root) => [...(root || document).querySelectorAll('table[aria-label="Spot holdings"] tbody tr[data-asset]')].map((tr) => [...tr.children].map((td) => td.innerText.trim())),
};`;
async function waitFor(expr, ms = 30000, what = expr) {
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
  await waitFor(`document.body.innerText.includes('Production trading right now')`);
  await ev(H);
}
async function shot(name) {
  await sleep(500);
  const m = await cdp('Page.getLayoutMetrics');
  const h = Math.min(Math.ceil(m.cssContentSize.height), 3600);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1400, height: h, deviceScaleFactor: 1, mobile: false });
  const r = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  await cdp('Emulation.clearDeviceMetricsOverride');
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(r.data, 'base64'));
  log(`  screenshot ${name}.png`);
}
const api = async () => (await (await fetch(`${BASE}/api/live`)).json()).accounts[0];
const rowsObj = (rows) => Object.fromEntries(rows.map(([a, f, l, t]) => [a, { free: f, locked: l, total: t }]));

// ------------------------------------------------------------------------------------- flow
(async () => {
  await new Promise((r) => {
    const s = spawn(process.execPath, [join(SERVER, 'review/binance-sim-http.cjs')], { env: { PATH: process.env.PATH, SIM_PORT: new URL(SIM).port, SIM_CREDENTIALS: join(DIR, 'sim-credentials.json'), SIM_BTC_PRICE: '60000' }, stdio: ['ignore', 'pipe', 'inherit'] });
    s.stdout.once('data', r);
    process.on('exit', () => s.kill());
  });
  await startBackend();
  await startChrome();
  await openLive();

  // 1. Connect with a READ-ONLY key (account like the operator's: zero BTC/USDT, other assets only)
  await waitFor(`!!window.__h.btn('Connect Binance')`);
  await ev(`window.__h.click('Connect Binance')`);
  await waitFor(`!!document.querySelector('[name="binance-api-key"]')`);
  await ev(`window.__h.set('binance-api-key', ${JSON.stringify(CRED.readonly.apiKey)}); window.__h.set('binance-api-secret', ${JSON.stringify(CRED.readonly.secret)})`);
  await ev(`window.__h.click('Test connection')`);
  await waitFor(`document.body.innerText.includes('Connection OK') || document.body.innerText.includes('Connection failed')`);
  const tested = await ev(`({ text: document.body.innerText, rows: window.__h.rows(document.querySelector('[aria-label="Checked holdings"]')) })`);
  check('Test connection with a read-only key on a zero-BTC/USDT account: "Connection OK" (no SPOT-permission error)', /Connection OK/.test(tested.text) && !/SPOT permission/.test(tested.text), tested.text.slice(0, 400));
  const t1 = rowsObj(tested.rows);
  check('Test shows a "Spot holdings" table: BTC and USDT at zero, every other nonzero balance with free/locked/total, exact precision',
    t1.BTC?.total === '0' && t1.USDT?.total === '0' && t1.ETH?.total === '0.01234567' && t1.BNB?.free === '0.00000123' && t1.XYZ?.total === '12345.6789' && tested.rows.length === 5 && /Spot holdings/.test(tested.text), tested.rows);
  check('Test says this key is view-only and why (canTrade=false)', /View only: this key cannot start trading/.test(tested.text) && /canTrade=false/.test(tested.text));
  await shot('01-test-read-only-key');

  await ev(`document.querySelector('input[name=strategy][value="voltarget_50@1"]').click()`);
  await ev(`window.__h.set('account-label', 'spot-testnet')`);
  await ev(`window.__h.click('Save connection')`);
  await waitFor(`!!document.querySelector('[aria-label="Binance connection"]')`, 30000, 'connection card');
  await waitFor(`window.__h.rows().length >= 5`, 20000, 'holdings on the card');
  const acct = (await q('SELECT id, state, activated_at, strategy_id FROM live_accounts'))[0];
  check('Save with the read-only key: one account, PAUSED, never activated', acct && acct.state === 'paused' && !acct.activated_at, acct);
  const st1 = await ev(`window.__h.state()`);
  check('card shows the states separately: "Spot Testnet · Connected · Paused"', /Spot Testnet\s*·\s*Connected\s*·\s*Paused/.test(st1), st1);
  const card1 = await ev(`({ text: window.__h.card(), rows: window.__h.rows() })`);
  check('card shows the full Spot holdings table right after saving, last successful sync and "current"', card1.rows.length === 5 && /last successful sync/i.test(card1.text) && /current/i.test(card1.text) && /Refresh balances/.test(card1.text), card1);

  await ev(`window.__h.click('Start trading')`);
  await waitFor(`!!document.querySelector('[aria-label="Start trading check"]')`);
  const blocked = await ev(`document.querySelector('[aria-label="Start trading check"]').innerText`);
  check('read-only key: Start trading is unavailable and says exactly why; holdings stay visible', /Start trading is unavailable/.test(blocked) && /canTrade=false/.test(blocked) && (await ev(`window.__h.rows().length`)) === 5, blocked);
  await shot('02-read-only-start-unavailable');
  check('zero order submissions so far (test, save, dashboard, start check)', (await submissions()) === 0, await simStats());

  // 2. Reload, restart: still paused, still visible, re-synced read-only after the restart
  await openLive();
  await waitFor(`/Paused/.test(window.__h.state()) && window.__h.rows().length === 5`);
  const tRestart = new Date();
  await restartBackend();
  for (let i = 0; i < 60 && !((await api()).holdings.syncedAt > tRestart.toISOString()); i++) await sleep(500);
  await openLive();
  await waitFor(`/Paused/.test(window.__h.state()) && window.__h.rows().length === 5`);
  const after = await api();
  check('after reload and backend restart: paused, holdings visible, re-read after the restart', after.state === 'paused' && after.holdings.syncedAt > tRestart.toISOString() && !after.holdings.stale, after.holdings);

  // 3. Replace with a TRADING key; select a strategy; refresh; everything stays passive
  await ev(`window.__h.click('Replace credentials')`);
  await waitFor(`!!document.querySelector('[name="binance-api-key"]')`);
  await ev(`window.__h.set('binance-api-key', ${JSON.stringify(CRED.valid.apiKey)}); window.__h.set('binance-api-secret', ${JSON.stringify(CRED.valid.secret)})`);
  await ev(`window.__h.click('Save connection')`);
  await waitFor(`!!document.querySelector('[aria-label="Binance connection"]') && window.__h.rows().some((r) => r[0] === 'ETH' && r[3] === '0.5')`, 30000, 'trading-key holdings');
  const r2 = rowsObj(await ev(`window.__h.rows()`));
  check('trading key saved: holdings BTC 0.002, USDT 500, ETH 0.5, XYZ 7; still paused', r2.BTC?.total === '0.002' && r2.USDT?.total === '500' && r2.ETH?.total === '0.5' && r2.XYZ?.total === '7' && /Paused/.test(await ev(`window.__h.state()`)), r2);

  await ev(`window.__h.click('Change strategy')`);
  await waitFor(`!!document.querySelector('[aria-label="Binance connection"] input[name=strategy]')`);
  await ev(`document.querySelector('[aria-label="Binance connection"] input[name=strategy][value="trend_sma100d@1"]').click()`);
  await ev(`window.__h.click('Use this strategy (paused)')`);
  await waitFor(`!window.__h.btn('Cancel strategy change')`);
  check('strategy selected while paused (H2): stored, still paused', (await q('SELECT strategy_id, state FROM live_accounts'))[0].strategy_id === 'trend_sma100d@1' && (await api()).state === 'paused');

  await fetch(`${SIM}/__sim/deposit?apiKey=${encodeURIComponent(CRED.valid.apiKey)}&asset=USDT&amount=0.00000001`, { method: 'POST' });
  const s0 = (await api()).holdings.syncedAt;
  await sleep(1100);
  await ev(`window.__h.click('Refresh balances')`);
  await waitFor(`window.__h.rows().some((r) => r[0] === 'USDT' && r[3] === '500.00000001')`, 15000, 'refreshed USDT');
  check('Refresh balances re-reads the account (a 0.00000001 USDT deposit appears exactly) and updates the sync time', (await api()).holdings.syncedAt > s0);

  await openLive();
  await restartBackend();
  await openLive();
  await waitFor(`/Paused/.test(window.__h.state()) && window.__h.rows().length === 4`);
  const before = await submissions();
  const orders0 = (await q('SELECT count(*)::int n FROM live_orders'))[0].n;
  check('BEFORE START: zero order submissions and zero conversions after test, save, reload, restarts, refresh and strategy selection', before === 0 && orders0 === 0, { sim: await simStats(), orders0 });
  await shot('03-trading-key-paused');

  // 4. Start: confirmation lists the strategy, limits and what it may convert
  await ev(`window.__h.click('Start trading')`);
  await waitFor(`!!document.querySelector('[aria-label="Start trading check"]')`);
  const conf = await ev(`document.querySelector('[aria-label="Start trading check"]').innerText`);
  check('Start confirmation shows the strategy, its limits and which existing assets it may convert (ETH), and what stays (XYZ)',
    /Start Spot Testnet trading\?/.test(conf) && /H2/.test(conf) && /BTC at most/.test(conf) && /May convert\s*ETH/.test(conf) && /XYZ/.test(conf), conf);
  check('still zero submissions while the confirmation is open', (await submissions()) === 0);
  await shot('04-start-confirmation');
  await ev(`window.__h.click('Confirm: start trading')`);
  await waitFor(`/Trading/.test(window.__h.state())`, 20000, 'Trading state');
  for (let i = 0; i < 90 && (await submissions()) === 0; i++) await sleep(500);
  const started = await submissions();
  const conv = await q(`SELECT purpose, symbol, side, status FROM live_orders ORDER BY id`);
  check('after Start: the scheduler sends the strategy\'s orders (conversion of ETH included)', started > 0 && conv.some((o) => o.purpose === 'conversion' && o.symbol === 'ETHUSDT'), conv);
  await openLive();
  await waitFor(`/Spot Testnet\\s*·\\s*Connected\\s*·\\s*Trading/.test(window.__h.state())`);
  await shot('05-trading');

  // 5. Stop: paused, nothing sold, no new dispatch afterwards; reconciliation continues
  const hBefore = rowsObj(await ev(`window.__h.rows()`));
  await ev(`window.__h.click('Stop trading')`);
  await waitFor(`/Paused|Pause pending/.test(window.__h.state()) || /Paused: no new order|Pause pending/.test(window.__h.card())`, 20000, 'stop result');
  for (let i = 0; i < 60 && (await api()).state !== 'paused'; i++) await sleep(500);
  const confirmedAt = await submissions();
  const stopped = await api();
  check('Stop: confirmed "Paused" (no dispatch grant outstanding), account still connected, holdings visible', stopped.state === 'paused' && /Connected/.test(await ev(`window.__h.state()`)) && stopped.holdings.rows.length >= 3, { state: stopped.state, hs: await ev(`window.__h.state()`) });
  const cyc0 = (await q(`SELECT count(*)::int n FROM live_cycles`))[0].n;
  await sleep(40000); // > 2 scheduler cycles (LIVE_CYCLE_MS=15000)
  const cyc1 = (await q(`SELECT count(*)::int n FROM live_cycles`))[0].n;
  const last = (await q(`SELECT status FROM live_cycles ORDER BY id DESC LIMIT 1`))[0];
  check('after the confirmed Stop: zero new dispatches over 2+ scheduler cycles, which keep running paused (reconciling)', (await submissions()) === confirmedAt && cyc1 >= cyc0 + 2 && last.status === 'PAUSED', { confirmedAt, now: await simStats(), cyc0, cyc1, last });
  await ev(`window.__h.click('Refresh balances')`);
  await sleep(2000);
  await openLive();
  await waitFor(`/Paused/.test(window.__h.state())`);
  const hAfter = rowsObj(await ev(`window.__h.rows()`));
  check('Stop did not liquidate or convert: every holding is identical before Stop and after Stop + 2 cycles + a refresh while paused', JSON.stringify(hAfter) === JSON.stringify(hBefore) && Object.keys(hAfter).length >= 2, { hBefore, hAfter });
  check('refresh while paused: still zero new dispatches', (await submissions()) === confirmedAt);
  check('Start trading is needed again (the button is shown; Resume is gone)', !!(await ev(`!!window.__h.btn('Start trading')`)) && !(await ev(`!!window.__h.btn('Resume')`)));
  const resume = await fetch(`${BASE}/api/live/${stopped.id}/resume`, { method: 'POST' });
  check('the old Resume endpoint no longer starts a Binance account (Start trading re-checks permissions)', resume.status === 400 && (await api()).state === 'paused');
  await shot('06-stopped-paused');

  check('production untouched: LIVE_PRODUCTION_ENABLED=false and production lines identical; no production account', prodLines(readFileSync(ENVF, 'utf8')) === prod0 && (await (await fetch(`${BASE}/api/live`)).json()).productionEnabled === false && (await q(`SELECT count(*)::int n FROM live_accounts WHERE environment='production'`))[0].n === 0);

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
