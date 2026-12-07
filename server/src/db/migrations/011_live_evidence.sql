-- Exchange evidence for dispatch and balances (additive; balances, fills and cash flows are not modified).
-- sign_timestamp / recv_window_ms: the signed request's timestamp and recvWindow. Binance rejects a delivery after
--   sign_timestamp + recv_window_ms, so a delayed request cannot be accepted after that exchange time.
-- send_outcome: what the one dispatch call for the grant returned, recorded by the worker that made it
--   ('accepted: ...', 'rejected: ...', 'not_sent: ...' when the request provably never left, 'unknown: ...').
-- watch / resolution_basis: an order released without being seen on Binance keeps being looked up, so a late
--   fill and its fee are booked under the original client id.
ALTER TABLE live_orders
  ADD COLUMN sign_timestamp bigint,
  ADD COLUMN recv_window_ms integer,
  ADD COLUMN send_outcome text,
  ADD COLUMN send_outcome_at timestamptz,
  ADD COLUMN watch boolean NOT NULL DEFAULT false,
  ADD COLUMN resolution_basis text;

-- Snapshot freshness: the newest account updateTime already used, and the fills a snapshot has confirmed.
ALTER TABLE live_accounts
  ADD COLUMN balance_seen_through timestamptz,
  ADD COLUMN balances_confirmed_through timestamptz;

-- Orders released by operator attestation alone (resolve-no-order before this migration) stay under watch.
UPDATE live_orders SET watch = true,
  resolution_basis = 'attestation: released by operator statement before migration 011; not exchange evidence'
WHERE status = 'NOT_ACCEPTED';

CREATE INDEX live_orders_watch ON live_orders (account_id) WHERE watch;
