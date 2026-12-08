-- Spot holdings snapshot for the dashboard (docs/LIVE.md §5). Written by read-only syncs (signed GET /api/v3/account
-- only): on Save, on Refresh balances, and every scheduler tick, also while the account is paused. Additive.
ALTER TABLE live_accounts
  ADD COLUMN IF NOT EXISTS holdings jsonb,                 -- [{asset, free, locked, total}] exact decimal strings
  ADD COLUMN IF NOT EXISTS holdings_synced_at timestamptz, -- last successful read
  ADD COLUMN IF NOT EXISTS holdings_error text,            -- last failed read (cleared by a successful one)
  ADD COLUMN IF NOT EXISTS holdings_error_at timestamptz,
  ADD COLUMN IF NOT EXISTS trading_access jsonb;           -- what the last read said about trading (canTrade, key restrictions)
