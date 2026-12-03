-- Market data. first_seen_at = when this system first stored the bar (point-in-time knowledge).
CREATE TABLE IF NOT EXISTS candles (
  venue          text        NOT NULL,   -- binance | coinbase | binance_um_premium
  symbol         text        NOT NULL,   -- BTCUSDT | BTC-USD | USDT-USD
  interval       text        NOT NULL,   -- 1h
  open_time      timestamptz NOT NULL,
  close_time     timestamptz NOT NULL,
  open           double precision NOT NULL,
  high           double precision NOT NULL,
  low            double precision NOT NULL,
  close          double precision NOT NULL,
  volume         double precision,
  quote_volume   double precision,
  taker_buy_base double precision,
  trades         integer,
  first_seen_at  timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (venue, symbol, interval, open_time)
);

-- Sampled top-of-book (once a minute) for spread history.
CREATE TABLE IF NOT EXISTS book_snapshots (
  venue   text NOT NULL,
  symbol  text NOT NULL,
  ts      timestamptz NOT NULL,
  bid     double precision NOT NULL,
  ask     double precision NOT NULL,
  bid_qty double precision,
  ask_qty double precision,
  PRIMARY KEY (venue, symbol, ts)
);

CREATE TABLE IF NOT EXISTS strategies (
  id          text PRIMARY KEY,          -- e.g. breakout_confirmed@1
  name        text NOT NULL,
  version     integer NOT NULL,
  description text NOT NULL,
  params      jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS portfolios (
  id               serial PRIMARY KEY,
  name             text NOT NULL UNIQUE,
  strategy_id      text NOT NULL REFERENCES strategies(id),
  mode             text NOT NULL CHECK (mode IN ('PAPER','LIVE')),
  status           text NOT NULL CHECK (status IN ('active','paused','testing','stopped')),
  role             text NOT NULL DEFAULT 'candidate', -- candidate | baseline
  starting_capital double precision NOT NULL,
  started_at       timestamptz NOT NULL DEFAULT now()
);

-- Current account state; always updated in the same transaction as a fill.
CREATE TABLE IF NOT EXISTS balances (
  portfolio_id   integer PRIMARY KEY REFERENCES portfolios(id),
  usdt           double precision NOT NULL,
  btc            double precision NOT NULL,
  entry_price    double precision,     -- avg fill price of the open position (incl. nothing else)
  entry_time     timestamptz,
  stop_price     double precision,     -- initial stop fixed at entry
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Every hourly evaluation, including no-ops, skips and blocks. One per portfolio per bar.
CREATE TABLE IF NOT EXISTS decisions (
  id              bigserial PRIMARY KEY,
  portfolio_id    integer NOT NULL REFERENCES portfolios(id),
  strategy_id     text NOT NULL,
  bar_open_time   timestamptz NOT NULL,
  decided_at      timestamptz NOT NULL DEFAULT now(),
  action          text NOT NULL CHECK (action IN ('BUY','SELL','HOLD','STAY_CASH','SKIP','BLOCKED','MISSED')),
  signal          text NOT NULL,       -- ENTER | EXIT | NONE
  reason          text NOT NULL,
  conditions      jsonb NOT NULL,
  inputs          jsonb NOT NULL,      -- snapshot of observed values at decision time
  intended_order  jsonb,
  UNIQUE (portfolio_id, bar_open_time)
);

CREATE TABLE IF NOT EXISTS orders (
  id               bigserial PRIMARY KEY,
  client_order_id  text NOT NULL UNIQUE,  -- derived from decision id: idempotency key
  portfolio_id     integer NOT NULL REFERENCES portfolios(id),
  decision_id      bigint NOT NULL UNIQUE REFERENCES decisions(id),
  side             text NOT NULL CHECK (side IN ('BUY','SELL')),
  status           text NOT NULL CHECK (status IN ('PENDING','FILLED','REJECTED','CANCELLED')),
  status_reason    text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fills (
  id            bigserial PRIMARY KEY,
  order_id      bigint NOT NULL UNIQUE REFERENCES orders(id),
  portfolio_id  integer NOT NULL REFERENCES portfolios(id),
  side          text NOT NULL,
  qty           double precision NOT NULL,   -- BTC traded (gross)
  price         double precision NOT NULL,   -- simulated average fill price
  quote_qty     double precision NOT NULL,   -- USDT notional (gross)
  fee           double precision NOT NULL,
  fee_asset     text NOT NULL,
  fee_usdt      double precision NOT NULL,
  ref_bid       double precision NOT NULL,
  ref_ask       double precision NOT NULL,
  book_ts       timestamptz NOT NULL,        -- time of the order-book snapshot used
  latency_ms    integer NOT NULL,            -- decision -> book snapshot
  slippage_bps  double precision NOT NULL,   -- vs mid at book_ts
  model         text NOT NULL,               -- fill model id
  filled_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS equity_snapshots (
  portfolio_id integer NOT NULL REFERENCES portfolios(id),
  ts           timestamptz NOT NULL,
  equity       double precision NOT NULL,
  usdt         double precision NOT NULL,
  btc          double precision NOT NULL,
  mark_price   double precision NOT NULL,
  PRIMARY KEY (portfolio_id, ts)
);

CREATE TABLE IF NOT EXISTS system_events (
  id      bigserial PRIMARY KEY,
  ts      timestamptz NOT NULL DEFAULT now(),
  level   text NOT NULL,     -- info | warn | error
  kind    text NOT NULL,     -- feed_stale | feed_gap | backfill | restart | reconcile ...
  message text NOT NULL,
  data    jsonb
);

-- Every backtest variant ever run (research log). period = dev | validation | holdout.
CREATE TABLE IF NOT EXISTS backtest_runs (
  id           bigserial PRIMARY KEY,
  strategy_id  text NOT NULL,
  period       text NOT NULL,
  start_time   timestamptz NOT NULL,
  end_time     timestamptz NOT NULL,
  cost_model   jsonb NOT NULL,
  metrics      jsonb NOT NULL,
  equity       jsonb NOT NULL,   -- downsampled [[ts, equity], ...]
  trades       jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS decisions_portfolio_time ON decisions (portfolio_id, bar_open_time DESC);
CREATE INDEX IF NOT EXISTS fills_portfolio_time ON fills (portfolio_id, filled_at);
CREATE INDEX IF NOT EXISTS system_events_ts ON system_events (ts DESC);
