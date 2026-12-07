-- Live execution safety (docs/LIVE.md §7): an order whose Binance status is final but whose trades are not all booked
-- yet stays open locally as RECONCILING; the exchange's own status is kept separately. Absent lookups are counted so
-- "never accepted" needs repeated evidence, not one miss.
ALTER TABLE live_orders ADD COLUMN IF NOT EXISTS exchange_status text;
ALTER TABLE live_orders ADD COLUMN IF NOT EXISTS not_found_count int NOT NULL DEFAULT 0;
DROP INDEX IF EXISTS live_orders_open;
CREATE INDEX live_orders_open ON live_orders (account_id)
  WHERE status IN ('INTENT', 'SUBMITTING', 'NEW', 'PARTIALLY_FILLED', 'UNKNOWN', 'RECONCILING');
