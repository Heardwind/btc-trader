import { useEffect, useRef, useState } from 'react';

export async function get<T>(path: string): Promise<T> {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${r.status} ${path}`);
  return r.json();
}

/** Poll an endpoint. Keeps the last good value and reports when it is failing. reload() fetches now and keeps the
 *  current value on screen meanwhile (a new path clears it, since it is a different resource). */
export function usePoll<T>(path: string | null, ms: number): { data: T | null; error: string | null; at: number | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [at, setAt] = useState<number | null>(null);
  const [nonce, setNonce] = useState(0);
  const pathRef = useRef(path);
  const loadedPath = useRef<string | null>(null);
  pathRef.current = path;
  useEffect(() => {
    if (!path) return;
    let alive = true;
    if (loadedPath.current !== path) setData(null);
    loadedPath.current = path;
    const load = () =>
      get<T>(path)
        .then((d) => {
          if (alive && pathRef.current === path) {
            setData(d);
            setError(null);
            setAt(Date.now());
          }
        })
        .catch((e) => alive && setError(String(e.message ?? e)));
    load();
    const t = setInterval(load, ms);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [path, ms, nonce]);
  return { data, error, at, reload: () => setNonce((n) => n + 1) };
}

// ---- API shapes (subset of what the server returns) ----

export interface Condition {
  key: string;
  label: string;
  met: boolean | null;
  value: number | null;
  threshold: number | null;
  op: string;
  unit?: string;
  role: 'entry' | 'filter' | 'exit';
}

export interface PortfolioSummary {
  id: number;
  name: string;
  strategyId: string;
  strategyName: string;
  strategyDescription: string;
  version: number;
  status: string;
  archived: boolean;
  archivedAt: string | null;
  archivedNote: string | null;
  role: string;
  mode: string;
  startedAt: string;
  startingCapital: number;
  usdt: number;
  btc: number;
  markPrice: number | null;
  markStale: boolean;
  btcValue: number | null;
  equity: number | null;
  exposure: number | null;
  netPnl: number | null;
  netPnlPct: number | null;
  currentDrawdown: number;
  maxDrawdown: number;
  closedTrades: number;
  fills?: number;
  kind?: 'position' | 'ladder';
  lots?: { closedLots: number; openLots: number; realizedPnl: number; unrealizedPnl: number | null; deployedUsdt: number; avgHoldHoursClosed: number | null; oldestOpenAgeHours: number | null } | null;
  winRate: number | null;
  avgExposure: number | null;
  fees: number;
  turnover: number | null;
  lastDecision: { action: string; reason: string; decided_at: string; bar_open_time: string } | null;
}

export interface Overview {
  mode: string;
  serverTime: number;
  engine: { version: string; fillModel: string; startedAt: number; lastTickAt: number | null; nextDecisionAt: number };
  market: {
    mid: number | null;
    spreadBps: number | null;
    bookTs: number | null;
    bookAgeMs: number | null;
    bookStale: boolean;
    feeds: { key: string; lastOkAt: number | null; lastBarOpen: number | null; stale: boolean; error: string | null }[];
  };
  risk: { maxExposure: number; maxSpreadBps: number; maxBookAgeMs: number; dailyLossLimitPct: number; emergencyStop: boolean };
  costs: { feeBps: number; extraSlippageBps: number; backtestSlippageBps: number };
  portfolios: PortfolioSummary[];
}

export interface Decision {
  id: string;
  portfolio_id: number;
  portfolio: string;
  strategy_id: string;
  bar_open_time: string;
  decided_at: string;
  action: string;
  signal: string;
  reason: string;
  conditions: Condition[];
  inputs: Record<string, any>;
  order_status: string | null;
  status_reason: string | null;
  qty: number | null;
  price: number | null;
  fee: number | null;
  fee_asset: string | null;
  fee_usdt: number | null;
  filled_at: string | null;
  slippage_bps: number | null;
  latency_ms: number | null;
}

export interface SystemEvent {
  id: string;
  ts: string;
  level: string;
  kind: string;
  message: string;
}
