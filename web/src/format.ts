export const DASH = '—';

export const usd = (n: number | null | undefined, d = 2) =>
  n === null || n === undefined || !Number.isFinite(n) ? DASH : n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

export const signedUsd = (n: number | null | undefined, d = 2) => (n === null || n === undefined ? DASH : `${n >= 0 ? '+' : '−'}${usd(Math.abs(n), d)}`);

export const pct = (n: number | null | undefined, d = 2, signed = false) =>
  n === null || n === undefined || !Number.isFinite(n) ? DASH : `${signed ? (n >= 0 ? '+' : '−') : ''}${(Math.abs(signed ? n : n) * 100).toFixed(d)}%`;

export const btc = (n: number | null | undefined) => (n === null || n === undefined ? DASH : n.toFixed(5));

export const time = (t: string | number | null | undefined) => {
  if (t === null || t === undefined) return DASH;
  const d = new Date(t);
  return `${d.toISOString().slice(5, 10)} ${d.toISOString().slice(11, 16)} UTC`;
};

export const ago = (ms: number | null | undefined) => {
  if (ms === null || ms === undefined) return 'never';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${(s / 3600).toFixed(1)}h ago`;
};

export const countdown = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};

/** Fixed categorical order (validated: dark surface #191919, all checks pass for 5 slots). Color follows portfolio id. */
export const SERIES = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263', '#8b6b3e', '#5f6b7a'];
// Colors follow the portfolios' display order (ids can have gaps), so up to 8 portfolios never share a color.
let seriesOrder: number[] = [];
export const setSeriesOrder = (ids: number[]) => {
  seriesOrder = ids;
};
export const seriesColor = (portfolioId: number) => {
  const i = seriesOrder.indexOf(portfolioId);
  return SERIES[(i >= 0 ? i : portfolioId - 1) % SERIES.length];
};

export const ACTION_META: Record<string, { label: string; icon: string; cls: string }> = {
  BUY: { label: 'Buy', icon: '▲', cls: 'a-buy' },
  SELL: { label: 'Sell', icon: '▼', cls: 'a-sell' },
  HOLD: { label: 'Hold', icon: '■', cls: 'a-neutral' },
  STAY_CASH: { label: 'Stay in cash', icon: '○', cls: 'a-neutral' },
  SKIP: { label: 'Skipped signal', icon: '↷', cls: 'a-skip' },
  BLOCKED: { label: 'Blocked', icon: '⛔', cls: 'a-blocked' },
  MISSED: { label: 'Missed (offline)', icon: '⌀', cls: 'a-blocked' },
};

export function fmtCondValue(v: number | null, unit?: string) {
  if (v === null || v === undefined) return DASH;
  if (unit === 'ratio') return `${(v * 100).toFixed(1)}%`;
  if (unit === 'x') return `${v.toFixed(2)}×`;
  if (unit === 'bps') return `${v.toFixed(2)} bps`;
  if (unit === 'h') return `${v} h`;
  if (unit === 'days') return `${v} d`;
  return usd(v, 0);
}

/** Hours as "5h", "3.2d". */
export const hours = (h: number | null | undefined) => (h === null || h === undefined || !Number.isFinite(h) ? DASH : h < 48 ? `${h.toFixed(h < 10 ? 1 : 0)}h` : `${(h / 24).toFixed(1)}d`);
