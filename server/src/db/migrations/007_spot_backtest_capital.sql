-- Spot backtests at more than one starting capital (90 USDT primary, 10,000 USDT for continuity with §5–§12).
-- Every spot run stored before this migration used 10,000 USDT.
ALTER TABLE backtest_runs ADD COLUMN IF NOT EXISTS capital double precision NOT NULL DEFAULT 10000;
