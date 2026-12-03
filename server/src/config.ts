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
  // Only PAPER is implemented. LIVE needs a separate execution service and explicit approval.
  mode: (process.env.TRADING_MODE ?? 'PAPER').toUpperCase() as 'PAPER' | 'LIVE',
  startingCapital: num('STARTING_CAPITAL_USDT', 10000),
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
};

if (config.mode !== 'PAPER') {
  throw new Error('Only TRADING_MODE=PAPER is supported. Live trading requires a separate, manually approved phase.');
}
