-- Live H4 lot ladders (docs/LIVE.md §2b). Additive: existing accounts, orders and books are unchanged.
-- A ladder order carries its level (buy) or the lot it sells, written in the same INSERT as the order itself, so a lot
-- can always be rebuilt from the order's booked fills (late fills included), never from an in-memory decision.
ALTER TABLE live_orders ADD COLUMN IF NOT EXISTS ladder_level int, ADD COLUMN IF NOT EXISTS ladder_lot_id bigint, ADD COLUMN IF NOT EXISTS ladder_target_pct double precision;

CREATE TABLE IF NOT EXISTS live_ladder_lots (
  id              bigserial PRIMARY KEY,
  account_id      int NOT NULL REFERENCES live_accounts(id),
  strategy_id     text NOT NULL,
  level           int NOT NULL,
  status          text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED', 'RELEASED')),
  entry_order_id  bigint NOT NULL UNIQUE REFERENCES live_orders(id),
  entry_time      timestamptz NOT NULL,
  entry_price     double precision NOT NULL,
  qty_net         double precision NOT NULL,      -- BTC received for the lot (after a BTC buy fee)
  cost_usdt       double precision NOT NULL,      -- USDT spent (gross quote)
  sold_qty        double precision NOT NULL DEFAULT 0,
  proceeds_usdt   double precision NOT NULL DEFAULT 0, -- net of a USDT sell fee
  exit_time       timestamptz,
  exit_target_pct double precision,
  realized_pnl    double precision,
  note            text,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS live_ladder_lots_open ON live_ladder_lots (account_id) WHERE status = 'OPEN';

CREATE TABLE IF NOT EXISTS live_ladder_state (
  account_id   int PRIMARY KEY REFERENCES live_accounts(id),
  strategy_id  text NOT NULL,
  reference    double precision,
  reference_at timestamptz,
  armed        jsonb NOT NULL,
  decided_bar  timestamptz,          -- open time of the last hourly bar decided
  pending      jsonb,                -- decision state awaiting its orders' final fills before settle()
  updated_at   timestamptz NOT NULL DEFAULT now()
);
