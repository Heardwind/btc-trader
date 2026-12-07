/* Synthetic hourly BTCUSDT candles (venue binance) for the disposable preview database. Not market data: 560 days of a
 * gently rising, noisy path ending at the last closed hour, so every strategy has the history it needs.
 * Usage: DATABASE_URL=postgres://...preview_test node seed-candles.cjs */
require('reflect-metadata');
const { Pool } = require('pg');
const { migrate } = require('../../dist/db/migrate');
const { upsertCandles } = require('../../dist/db/candles');
(async () => {
  if (!/_test$/.test(new URL(process.env.DATABASE_URL).pathname)) throw new Error('disposable *_test database only');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  await migrate(pool);
  const H = 3600e3, end = Math.floor(Date.now() / H) * H - H, n = 24 * 560, bars = [];
  for (let i = 0; i < n; i++) {
    const c = 45000 * (1 + (0.4 * i) / n) * (1 + 0.04 * Math.sin(i / 200) + 0.004 * Math.sin(i * 1.3));
    bars.push({ openTime: end - (n - 1 - i) * H, open: c, high: c, low: c, close: c, volume: 1, quoteVolume: c, takerBuyBase: 0.5 });
  }
  for (let i = 0; i < bars.length; i += 500) await upsertCandles(pool, 'binance', 'BTCUSDT', bars.slice(i, i + 500));
  console.log(`seeded ${bars.length} synthetic candles up to ${new Date(end).toISOString()}; last close ${bars.at(-1).close.toFixed(2)}`);
  await pool.end();
})();
