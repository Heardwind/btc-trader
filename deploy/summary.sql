-- Deterministic fingerprint of the database contents, run on the laptop (before the dump) and on the VM (right
-- after the restore, before the service starts). Identical output = identical data. Used by laptop-dump.sh and
-- restore.sh; prints no secrets (the database holds none: Binance keys live only in .env).
SET TIME ZONE 'UTC';
\pset format unaligned
\pset tuples_only on
\pset fieldsep ' | '
\pset null '-'

-- Row count of every table.
SELECT 'rows', table_name,
       (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I', table_name), false, true, '')))[1]::text
FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name;

-- Live accounts (state, strategy, activation, last cycle).
SELECT 'account', id, name, environment, strategy_id, state, activated_at, last_cycle_at, last_daily_close_done
FROM live_accounts ORDER BY id;

-- Ledger (what the bot believes each account holds).
SELECT 'ledger', account_id, asset, qty FROM live_ledger ORDER BY account_id, asset;

-- Orders, fills, cash flows: counts per status and a checksum over every row's key fields.
SELECT 'orders', status, count(*) FROM live_orders GROUP BY status ORDER BY status;
SELECT 'orders-md5', md5(COALESCE(string_agg(concat_ws(',', id, client_order_id, status, symbol, side, quantity, executed_qty, exchange_order_id, dispatch_pending), ';' ORDER BY id), '')) FROM live_orders;
SELECT 'fills-md5', md5(COALESCE(string_agg(concat_ws(',', id, order_id, trade_id, qty, price, commission, commission_asset, traded_at), ';' ORDER BY id), '')) FROM live_fills;
SELECT 'flows-md5', md5(COALESCE(string_agg(concat_ws(',', id, asset, amount, value_usdt, source, detected_at), ';' ORDER BY id), '')) FROM live_cash_flows;

-- Price history per feed.
SELECT 'candles', venue, symbol, interval, count(*), min(open_time), max(open_time) FROM candles GROUP BY venue, symbol, interval ORDER BY venue, symbol, interval;

-- Applied migrations.
SELECT 'migration', name FROM schema_migrations ORDER BY name;
