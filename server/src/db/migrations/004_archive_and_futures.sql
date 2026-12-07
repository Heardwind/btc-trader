-- 1. Archive: a portfolio that no longer trades but keeps every row (strategy id, balances, decisions,
--    orders, fills, equity, backtests). The engine only decides for 'active' and 'testing'.
ALTER TABLE portfolios DROP CONSTRAINT IF EXISTS portfolios_status_check;
ALTER TABLE portfolios ADD CONSTRAINT portfolios_status_check CHECK (status IN ('active','paused','testing','stopped','archived'));
ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS archived_note text;
UPDATE portfolios p SET status='archived', archived_at=now(),
  archived_note = 'Original hourly breakout experiment, archived 2026-12-03. Position at archive: '
    || CASE WHEN b.btc > 0 THEN b.btc || ' BTC open (kept, marked to market)' ELSE 'flat' END
FROM balances b WHERE b.portfolio_id=p.id AND p.strategy_id IN
  ('breakout_baseline@1','breakout_confirmed@1','breakout_confirmed_prem@1','breakout_flow@1','breakout_xvenue@1')
  AND p.status <> 'archived';

-- 2. USDⓈ-M perpetual research data. Funding settlements as published (actual settlement times).
CREATE TABLE IF NOT EXISTS funding_rates (
  symbol        text NOT NULL,
  funding_time  timestamptz NOT NULL,
  funding_rate  double precision NOT NULL,
  mark_price    double precision,          -- as published with the settlement (empty for some old rows)
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (symbol, funding_time)
);

-- Public contract-rule snapshots (exchangeInfo + premiumIndex), so every feasibility figure is timestamped.
CREATE TABLE IF NOT EXISTS futures_rule_snapshots (
  id          bigserial PRIMARY KEY,
  symbol      text NOT NULL,
  fetched_at  timestamptz NOT NULL,
  mark_price  double precision NOT NULL,
  mark_time   timestamptz NOT NULL,
  rules       jsonb NOT NULL,
  raw         jsonb NOT NULL
);

-- 3. Futures paper accounts: separate from the spot portfolios (own ledger, own tables).
CREATE TABLE IF NOT EXISTS futures_accounts (
  id               serial PRIMARY KEY,
  name             text NOT NULL UNIQUE,
  strategy_id      text NOT NULL,             -- e.g. fut_tsmom30_ls@1
  sides            text NOT NULL CHECK (sides IN ('long_flat','long_short')),
  cap              double precision NOT NULL, -- max effective exposure (notional / equity), 1 or 2
  leverage         integer NOT NULL,          -- isolated leverage setting used for margin
  mode             text NOT NULL DEFAULT 'PAPER' CHECK (mode = 'PAPER'),
  status           text NOT NULL CHECK (status IN ('testing','paused','archived')),
  starting_capital double precision NOT NULL,
  wallet           double precision NOT NULL,  -- USDT wallet balance (cash + isolated margin), realized only
  started_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS futures_decisions (
  id            bigserial PRIMARY KEY,
  account_id    integer NOT NULL REFERENCES futures_accounts(id),
  bar_open_time timestamptz NOT NULL,
  decided_at    timestamptz NOT NULL,
  target        integer NOT NULL CHECK (target IN (-1,0,1)),
  action        text NOT NULL CHECK (action IN ('OPEN_LONG','OPEN_SHORT','CLOSE','FLIP','HOLD','FLAT','SKIP','MISSED')),
  reason        text NOT NULL,
  inputs        jsonb NOT NULL,
  sizing        jsonb,                         -- feasibility check of the proposed order (also for skips)
  UNIQUE (account_id, bar_open_time)
);

CREATE TABLE IF NOT EXISTS futures_positions (
  id             bigserial PRIMARY KEY,
  account_id     integer NOT NULL REFERENCES futures_accounts(id),
  side           text NOT NULL CHECK (side IN ('LONG','SHORT')),
  status         text NOT NULL CHECK (status IN ('OPEN','CLOSED','LIQUIDATED')),
  qty            double precision NOT NULL,
  entry_price    double precision NOT NULL,
  entry_time     timestamptz NOT NULL,
  margin         double precision NOT NULL,    -- isolated margin posted (notional / leverage)
  liq_price      double precision NOT NULL,
  entry_fee      double precision NOT NULL,
  exit_price     double precision,
  exit_time      timestamptz,
  exit_fee       double precision,
  funding        double precision NOT NULL DEFAULT 0,  -- net funding received (+) / paid (−) while open
  price_pnl      double precision,
  realized_pnl   double precision,             -- price P&L − both fees + funding
  entry_decision bigint REFERENCES futures_decisions(id),
  exit_decision  bigint REFERENCES futures_decisions(id),
  exit_reason    text
);
CREATE UNIQUE INDEX IF NOT EXISTS futures_one_open ON futures_positions (account_id) WHERE status='OPEN';

CREATE TABLE IF NOT EXISTS futures_fills (
  id            bigserial PRIMARY KEY,
  account_id    integer NOT NULL REFERENCES futures_accounts(id),
  position_id   bigint NOT NULL REFERENCES futures_positions(id),
  decision_id   bigint REFERENCES futures_decisions(id),
  client_order_id text NOT NULL UNIQUE,
  side          text NOT NULL CHECK (side IN ('BUY','SELL')),
  reduce_only   boolean NOT NULL,
  qty           double precision NOT NULL,
  price         double precision NOT NULL,
  notional      double precision NOT NULL,
  fee           double precision NOT NULL,
  ref_bid       double precision NOT NULL,
  ref_ask       double precision NOT NULL,
  mark_price    double precision NOT NULL,
  slippage_bps  double precision NOT NULL,
  book_ts       timestamptz NOT NULL,
  filled_at     timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS futures_funding (
  account_id   integer NOT NULL REFERENCES futures_accounts(id),
  position_id  bigint NOT NULL REFERENCES futures_positions(id),
  funding_time timestamptz NOT NULL,
  rate         double precision NOT NULL,
  mark_price   double precision NOT NULL,
  amount       double precision NOT NULL,       -- + received, − paid
  PRIMARY KEY (position_id, funding_time)
);

CREATE TABLE IF NOT EXISTS futures_equity (
  account_id integer NOT NULL REFERENCES futures_accounts(id),
  ts         timestamptz NOT NULL,
  equity     double precision NOT NULL,
  wallet     double precision NOT NULL,
  unrealized double precision NOT NULL,
  mark_price double precision NOT NULL,
  PRIMARY KEY (account_id, ts)
);

CREATE TABLE IF NOT EXISTS futures_backtests (
  id          bigserial PRIMARY KEY,
  strategy_id text NOT NULL,
  sides       text NOT NULL,
  cap         double precision NOT NULL,
  period      text NOT NULL,
  kind        text NOT NULL DEFAULT 'primary',   -- primary | stress | sensitivity
  variant     text,
  cost_model  jsonb NOT NULL,
  metrics     jsonb NOT NULL,
  equity      jsonb NOT NULL,
  trades      jsonb NOT NULL,
  skips       jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
