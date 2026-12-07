-- Futures backtests and paper accounts at more than one starting capital (20, 50, 90 USDT).
-- Existing rows were all run with 90 USDT.
ALTER TABLE futures_backtests ADD COLUMN IF NOT EXISTS capital double precision NOT NULL DEFAULT 90;

-- Paper account names now carry their size; ids, ledgers and history are unchanged.
UPDATE futures_accounts SET name = name || ' · ' || starting_capital::int || ' USDT' WHERE name NOT LIKE '% USDT';
