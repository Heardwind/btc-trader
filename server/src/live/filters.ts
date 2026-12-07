/**
 * Binance spot symbol rules, read from GET /api/v3/exchangeInfo at run time (never hard-coded for live orders).
 * Quantities and prices are formatted as decimal strings on the exact step/tick grid, so no float artefact such as
 * 0.30961000000000004 is ever sent.
 */

export interface SymbolRules {
  symbol: string;
  status: string; // TRADING, BREAK, ...
  baseAsset: string;
  quoteAsset: string;
  orderTypes: string[];
  quoteOrderQtyMarketAllowed: boolean;
  tickSize: string;
  minPrice: number;
  maxPrice: number;
  stepSize: string; // LOT_SIZE
  minQty: number;
  maxQty: number;
  marketStepSize: string; // MARKET_LOT_SIZE (falls back to LOT_SIZE)
  marketMinQty: number;
  marketMaxQty: number;
  minNotional: number; // NOTIONAL.minNotional (or legacy MIN_NOTIONAL)
  maxNotional: number;
  applyMinToMarket: boolean;
  percentPrice: { bidUp: number; bidDown: number; askUp: number; askDown: number } | null; // PERCENT_PRICE_BY_SIDE
}

type RawFilter = Record<string, string | number | boolean> & { filterType: string };
export interface RawSymbol {
  symbol: string;
  status: string;
  baseAsset: string;
  quoteAsset: string;
  orderTypes: string[];
  quoteOrderQtyMarketAllowed?: boolean;
  filters: RawFilter[];
}

export function parseSymbol(s: RawSymbol): SymbolRules {
  const f = (t: string) => s.filters.find((x) => x.filterType === t);
  const lot = f('LOT_SIZE');
  const mlot = f('MARKET_LOT_SIZE');
  const price = f('PRICE_FILTER');
  const notional = f('NOTIONAL') ?? f('MIN_NOTIONAL');
  const pps = f('PERCENT_PRICE_BY_SIDE');
  const n = (v: unknown, d = 0) => (v === undefined || v === null ? d : Number(v));
  const mStep = mlot && Number(mlot.stepSize) > 0 ? String(mlot.stepSize) : String(lot?.stepSize ?? '0.00000001');
  return {
    symbol: s.symbol,
    status: s.status,
    baseAsset: s.baseAsset,
    quoteAsset: s.quoteAsset,
    orderTypes: s.orderTypes,
    quoteOrderQtyMarketAllowed: !!s.quoteOrderQtyMarketAllowed,
    tickSize: String(price?.tickSize ?? '0.01'),
    minPrice: n(price?.minPrice),
    maxPrice: n(price?.maxPrice, Infinity) || Infinity,
    stepSize: String(lot?.stepSize ?? '0.00000001'),
    minQty: n(lot?.minQty),
    maxQty: n(lot?.maxQty, Infinity) || Infinity,
    marketStepSize: mStep,
    marketMinQty: n(mlot?.minQty, n(lot?.minQty)),
    marketMaxQty: n(mlot?.maxQty, n(lot?.maxQty, Infinity)) || Infinity,
    minNotional: n(notional?.minNotional),
    maxNotional: n(notional?.maxNotional, Infinity) || Infinity,
    applyMinToMarket: notional ? notional.applyMinToMarket !== false : true,
    percentPrice: pps ? { bidUp: n(pps.bidMultiplierUp), bidDown: n(pps.bidMultiplierDown), askUp: n(pps.askMultiplierUp), askDown: n(pps.askMultiplierDown) } : null,
  };
}

/** Number of decimals of a step such as "0.00001000" → 5, "1.00000000" → 0. */
export function decimals(step: string): number {
  const t = step.includes('.') ? step.replace(/0+$/, '') : step;
  const i = t.indexOf('.');
  return i < 0 ? 0 : t.length - i - 1;
}

/** Floor `x` to a multiple of `step`, as an exact decimal string with the step's precision. */
export function floorToStep(x: number, step: string): string {
  const d = decimals(step);
  const unit = 10 ** d;
  const stepUnits = Math.round(Number(step) * unit);
  if (!(x > 0) || stepUnits <= 0) return (0).toFixed(d);
  const units = Math.floor((x * unit) / stepUnits + 1e-9) * stepUnits; // +1e-9 absorbs float noise such as 0.29999999
  return (units / unit).toFixed(d);
}

export function roundToTick(x: number, tick: string, mode: 'down' | 'up'): string {
  const d = decimals(tick);
  const unit = 10 ** d;
  const t = Math.round(Number(tick) * unit);
  const units = (mode === 'down' ? Math.floor((x * unit) / t + 1e-9) : Math.ceil((x * unit) / t - 1e-9)) * t;
  return (units / unit).toFixed(d);
}

export type OrderCheck = { ok: true } | { ok: false; reason: string };

/** The exchange filters an IOC LIMIT order must pass (LOT_SIZE, PRICE_FILTER, NOTIONAL, PERCENT_PRICE_BY_SIDE). */
export function checkLimitOrder(r: SymbolRules, side: 'BUY' | 'SELL', qty: string, price: string, avgPrice: number | null): OrderCheck {
  const q = Number(qty);
  const p = Number(price);
  if (r.status !== 'TRADING') return { ok: false, reason: `${r.symbol} is not trading (status ${r.status})` };
  if (!(q > 0)) return { ok: false, reason: 'quantity rounds to zero at the lot step' };
  if (q < r.minQty) return { ok: false, reason: `quantity ${qty} below minimum ${r.minQty}` };
  if (q > r.maxQty) return { ok: false, reason: `quantity ${qty} above maximum ${r.maxQty}` };
  if (p < r.minPrice || p > r.maxPrice) return { ok: false, reason: `price ${price} outside [${r.minPrice}, ${r.maxPrice}]` };
  if (q * p < r.minNotional) return { ok: false, reason: `notional ${(q * p).toFixed(2)} ${r.quoteAsset} below the ${r.minNotional} minimum` };
  if (q * p > r.maxNotional) return { ok: false, reason: `notional above the ${r.maxNotional} maximum` };
  if (r.percentPrice && avgPrice) {
    const [lo, hi] = side === 'BUY' ? [r.percentPrice.bidDown, r.percentPrice.bidUp] : [r.percentPrice.askDown, r.percentPrice.askUp];
    if (p < avgPrice * lo || p > avgPrice * hi) return { ok: false, reason: `price ${price} outside the PERCENT_PRICE_BY_SIDE band` };
  }
  return { ok: true };
}
