function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid number for ${name}: ${v}`);
  return n;
}

export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://trader:trader@localhost:5434/trader',
  port: num('PORT', 3000),
  // TRADING_MODE governs the paper engine only (always PAPER). Real orders go through the separate live execution
  // layer (src/live, docs/LIVE.md), configured per live account and gated below.
  mode: (process.env.TRADING_MODE ?? 'PAPER').toUpperCase() as 'PAPER' | 'LIVE',
  startingCapital: num('STARTING_CAPITAL_USDT', 10000),
  // Spot backtests run at each of these starting balances; the first is the primary one shown by default.
  spotBacktestCapitals: (process.env.SPOT_BACKTEST_CAPITALS ?? '90,10000').split(',').map((x) => {
    const n = Number(x);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid SPOT_BACKTEST_CAPITALS entry: ${x}`);
    return n;
  }),
  feeBps: num('FEE_BPS', 10),
  extraSlippageBps: num('EXTRA_SLIPPAGE_BPS', 1),
  backtestSlippageBps: num('BACKTEST_SLIPPAGE_BPS', 3),
  risk: {
    maxExposure: num('MAX_EXPOSURE', 1.0),
    maxSpreadBps: num('MAX_SPREAD_BPS', 5),
    maxBookAgeMs: num('MAX_BOOK_AGE_MS', 15000),
    dailyLossLimitPct: num('DAILY_LOSS_LIMIT_PCT', 5),
    emergencyStop: (process.env.EMERGENCY_STOP ?? 'false') === 'true',
  },
  // Decision timing: evaluate an hourly bar no earlier than this after its close
  // (lets Coinbase finalize its candle), and give up waiting for missing inputs after the deadline.
  decisionDelayMs: 30_000,
  decisionDeadlineMs: 5 * 60_000,
  // If the engine was offline, a bar older than this is recorded as MISSED rather than traded.
  maxDecisionLagMs: 15 * 60_000,
  live: {
    // Second, server-side gate for real money: production live accounts send orders only if this is exactly "true"
    // AND the account was activated with the typed confirmation phrase. Default: off.
    productionEnabled: process.env.LIVE_PRODUCTION_ENABLED === 'true',
    // Credentials: BINANCE_TESTNET_* / BINANCE_PRODUCTION_* values in the backend .env, written by the dashboard
    // (src/live/credential-store.ts). LIVE_ENV_FILE names that file; default: the repository's root .env, the file the
    // server is started with (--env-file=../.env). Legacy: a key file outside the repository (chmod 600).
    envFile: process.env.LIVE_ENV_FILE || undefined,
    // Spot Testnet only, for the local simulator: an http://127.0.0.1 / localhost URL. Production cannot be redirected.
    testnetBaseUrl: process.env.LIVE_TESTNET_BASE_URL || undefined,
    testnetKeyFile: process.env.BINANCE_TESTNET_KEY_FILE || undefined,
    productionKeyFile: process.env.BINANCE_PRODUCTION_KEY_FILE || undefined,
    cycleMs: num('LIVE_CYCLE_MS', 60_000),
    recvWindowMs: num('LIVE_RECV_WINDOW_MS', 5000),
  },
};

if (config.live.testnetBaseUrl && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(config.live.testnetBaseUrl)) {
  throw new Error('LIVE_TESTNET_BASE_URL may only point at a local simulator (http://127.0.0.1:PORT)');
}

if (config.mode !== 'PAPER') {
  throw new Error('TRADING_MODE must stay PAPER: the paper engine never trades. Real orders use the live execution layer (docs/LIVE.md).');
}
