-- Permanent deletion of the five archived hourly breakout variants (H1, rejected; archived 2026-12-03).
-- Scope: exactly these five strategy ids, their dedicated paper portfolios and every row that belongs to them.
-- Shared market data (candles, book snapshots, funding, futures tables) and all other strategies are untouched.
CREATE TEMP TABLE _del_strategy (id text PRIMARY KEY) ON COMMIT DROP;
INSERT INTO _del_strategy (id) VALUES
  ('breakout_baseline@1'),
  ('breakout_confirmed@1'),
  ('breakout_confirmed_prem@1'),
  ('breakout_flow@1'),
  ('breakout_xvenue@1');

CREATE TEMP TABLE _del_portfolio ON COMMIT DROP AS
  SELECT id FROM portfolios WHERE strategy_id IN (SELECT id FROM _del_strategy);

-- Children first (foreign keys reference portfolios, decisions, orders and fills).
DELETE FROM ladder_state     WHERE portfolio_id IN (SELECT id FROM _del_portfolio);
DELETE FROM lots             WHERE portfolio_id IN (SELECT id FROM _del_portfolio);
DELETE FROM equity_snapshots WHERE portfolio_id IN (SELECT id FROM _del_portfolio);
DELETE FROM fills            WHERE portfolio_id IN (SELECT id FROM _del_portfolio);
DELETE FROM orders           WHERE portfolio_id IN (SELECT id FROM _del_portfolio);
DELETE FROM decisions        WHERE portfolio_id IN (SELECT id FROM _del_portfolio)
                                OR strategy_id IN (SELECT id FROM _del_strategy);
DELETE FROM balances         WHERE portfolio_id IN (SELECT id FROM _del_portfolio);
DELETE FROM portfolios       WHERE id IN (SELECT id FROM _del_portfolio);
DELETE FROM backtest_runs    WHERE strategy_id IN (SELECT id FROM _del_strategy);
DELETE FROM strategies       WHERE id IN (SELECT id FROM _del_strategy);
