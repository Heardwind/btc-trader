-- Separate the pre-registered runs shown on the dashboard from robustness runs (sensitivity scans,
-- friction stress). All of them stay in the research log.
ALTER TABLE backtest_runs ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'primary';
ALTER TABLE backtest_runs ADD COLUMN IF NOT EXISTS variant text; -- e.g. 'sma=150d', 'slippage=6bps'
