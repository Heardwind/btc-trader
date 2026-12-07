-- Live / testnet spot execution (docs/LIVE.md). Paper tables are untouched; futures stay research-only.
-- One live account = one Binance spot account (testnet, production, or the deterministic simulator) controlled by
-- exactly one strategy. Nothing here stores API keys: those are read on the server from a key file outside the repo.

CREATE TABLE IF NOT EXISTS live_accounts (
  id             serial PRIMARY KEY,
  name           text NOT NULL UNIQUE,
  environment    text NOT NULL CHECK (environment IN ('sim', 'testnet', 'production')),
  strategy_id    text NOT NULL,
  scope          text NOT NULL DEFAULT 'dedicated' CHECK (scope IN ('dedicated', 'allowlist')),
  allowlist      text[] NOT NULL DEFAULT '{}',
  -- disabled: no orders, no polling of private endpoints. active: autonomous. paused: reconcile only, no new orders.
  state          text NOT NULL DEFAULT 'disabled' CHECK (state IN ('disabled', 'active', 'paused')),
  activated_at   timestamptz,
  activation_note text,
  paused_at      timestamptz,
  pause_reason   text,
  limits         jsonb NOT NULL DEFAULT '{}',
  last_daily_close_done timestamptz,  -- latest 00:00 UTC close whose target was applied with the strategy's band
  rebalance_pending boolean NOT NULL DEFAULT false, -- finish a rebalance to the exact target (after a deposit or a partial fill)
  last_cycle_at  timestamptz,
  last_preflight jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
-- At most one live account per environment may be active or paused with a given strategy budget: one strategy owns
-- a given balance, so two strategies can never spend the same funds.
CREATE UNIQUE INDEX IF NOT EXISTS live_accounts_one_controller ON live_accounts (environment) WHERE state <> 'disabled';

-- One evaluation cycle: reconcile -> detect flows -> target -> plan -> orders.
CREATE TABLE IF NOT EXISTS live_cycles (
  id             bigserial PRIMARY KEY,
  account_id     int NOT NULL REFERENCES live_accounts(id),
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  trigger        text NOT NULL,
  status         text NOT NULL DEFAULT 'RUNNING',
  as_of_daily_close timestamptz,
  target_share   double precision,
  actual_share   double precision,
  equity_usdt    double precision,
  holdings       jsonb,
  plan           jsonb,
  waiting_for    text,
  notes          jsonb NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS live_cycles_account ON live_cycles (account_id, id DESC);

-- Order intent is written BEFORE the request is sent; client_order_id is unique and never reused.
CREATE TABLE IF NOT EXISTS live_orders (
  id               bigserial PRIMARY KEY,
  account_id       int NOT NULL REFERENCES live_accounts(id),
  cycle_id         bigint REFERENCES live_cycles(id),
  client_order_id  text NOT NULL UNIQUE,
  purpose          text NOT NULL,           -- rebalance | conversion
  symbol           text NOT NULL,
  side             text NOT NULL,
  type             text NOT NULL,
  time_in_force    text,
  price            text,
  quantity         text,
  quote_order_qty  text,
  status           text NOT NULL,           -- INTENT SUBMITTING NEW PARTIALLY_FILLED FILLED CANCELED EXPIRED REJECTED UNKNOWN NOT_ACCEPTED
  exchange_order_id bigint,
  executed_qty     double precision NOT NULL DEFAULT 0,
  cumm_quote_qty   double precision NOT NULL DEFAULT 0,
  reason           text,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  submitted_at     timestamptz,
  resolved_at      timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS live_orders_open ON live_orders (account_id) WHERE status IN ('INTENT', 'SUBMITTING', 'NEW', 'PARTIALLY_FILLED', 'UNKNOWN');

-- Exchange trades; the (account, symbol, trade_id) key makes duplicate events (REST response, query, myTrades) harmless.
CREATE TABLE IF NOT EXISTS live_fills (
  id               bigserial PRIMARY KEY,
  account_id       int NOT NULL REFERENCES live_accounts(id),
  order_id         bigint REFERENCES live_orders(id),
  symbol           text NOT NULL,
  trade_id         bigint NOT NULL,
  side             text NOT NULL,
  price            double precision NOT NULL,
  qty              double precision NOT NULL,
  quote_qty        double precision NOT NULL,
  commission       double precision NOT NULL,
  commission_asset text NOT NULL,
  commission_usdt  double precision,
  traded_at        timestamptz NOT NULL,
  recorded_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, symbol, trade_id)
);

-- External cash flows (deposits > 0, withdrawals/transfers out < 0): balance changes our own fills do not explain.
CREATE TABLE IF NOT EXISTS live_cash_flows (
  id           bigserial PRIMARY KEY,
  account_id   int NOT NULL REFERENCES live_accounts(id),
  asset        text NOT NULL,
  amount       double precision NOT NULL,
  value_usdt   double precision,
  equity_before_usdt double precision,
  detected_at  timestamptz NOT NULL DEFAULT now(),
  cycle_id     bigint REFERENCES live_cycles(id),
  source       text NOT NULL,              -- initial | balance-reconciliation
  note         text
);

-- The ledger's view of every managed asset after the last reconciliation: expected = this + our fills since.
CREATE TABLE IF NOT EXISTS live_ledger (
  account_id   int NOT NULL REFERENCES live_accounts(id),
  asset        text NOT NULL,
  qty          double precision NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, asset)
);

CREATE TABLE IF NOT EXISTS live_equity (
  account_id   int NOT NULL REFERENCES live_accounts(id),
  ts           timestamptz NOT NULL,
  equity_usdt  double precision NOT NULL,
  btc_share    double precision,
  net_contributions double precision NOT NULL,
  PRIMARY KEY (account_id, ts)
);
