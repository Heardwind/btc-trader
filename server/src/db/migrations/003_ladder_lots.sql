-- H4 lot ladders: one decision may place several orders (one per lot/leg). Idempotency stays per leg:
-- client_order_id = paper-<portfolio>-<decision>-<leg> (single-position strategies keep leg 0 and their old ids).
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_decision_id_key;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS leg integer NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS orders_decision_leg ON orders (decision_id, leg);

-- Every lot, open or closed, with its own entry and exit. Written in the same transaction as its fill.
CREATE TABLE IF NOT EXISTS lots (
  id              bigserial PRIMARY KEY,
  portfolio_id    integer NOT NULL REFERENCES portfolios(id),
  level           integer NOT NULL,
  status          text NOT NULL CHECK (status IN ('OPEN','CLOSED')),
  entry_fill_id   bigint NOT NULL UNIQUE REFERENCES fills(id),
  entry_time      timestamptz NOT NULL,
  entry_price     double precision NOT NULL,
  qty_gross       double precision NOT NULL,   -- BTC bought
  qty_net         double precision NOT NULL,   -- BTC held after the BTC buy fee
  cost_usdt       double precision NOT NULL,   -- USDT spent
  entry_fee_usdt  double precision NOT NULL,
  exit_fill_id    bigint UNIQUE REFERENCES fills(id),
  exit_time       timestamptz,
  exit_price      double precision,
  exit_qty        double precision,
  proceeds_usdt   double precision,            -- after the USDT sell fee
  exit_fee_usdt   double precision,
  realized_pnl    double precision,
  exit_target_pct double precision             -- target in force when the exit was decided
);
CREATE UNIQUE INDEX IF NOT EXISTS lots_one_open_per_level ON lots (portfolio_id, level) WHERE status = 'OPEN';

-- Reference price and level arming, updated after every ladder decision.
CREATE TABLE IF NOT EXISTS ladder_state (
  portfolio_id  integer PRIMARY KEY REFERENCES portfolios(id),
  reference     double precision,
  reference_at  timestamptz,
  armed         jsonb NOT NULL,
  bar_open_time timestamptz NOT NULL,          -- decision that produced this state
  updated_at    timestamptz NOT NULL DEFAULT now()
);
