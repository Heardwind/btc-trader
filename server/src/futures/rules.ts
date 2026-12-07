/**
 * BTCUSDT USDⓈ-M perpetual: contract rules, order sizing and isolated-margin liquidation (docs/RESEARCH.md §13.1).
 * Pure functions shared by the backtest, the paper engine and the feasibility panel. Never rounds a quantity up and
 * never raises leverage to make an order fit: an order that does not fit is returned as a skip with its numbers.
 */

export interface FuturesRules {
  symbol: string;
  stepSize: number; // MARKET_LOT_SIZE step (BTC)
  minQty: number; // MARKET_LOT_SIZE minQty (BTC)
  minNotional: number; // MIN_NOTIONAL (USDT)
  tickSize: number;
  maintMarginRate: number; // used for liquidation (assumption, see source)
  takerFeeRate: number; // per side, of notional (assumption, see source)
  liquidationFeeRate: number; // informational; on liquidation the whole isolated margin is treated as lost
  source: Record<string, string>;
}

/** Values read on 2026-12-03 14:28 UTC from public exchangeInfo / Binance fee FAQ. */
export const RULES_2026_12_03: FuturesRules = {
  symbol: 'BTCUSDT',
  stepSize: 0.001,
  minQty: 0.001,
  minNotional: 50,
  tickSize: 0.1,
  maintMarginRate: 0.025,
  takerFeeRate: 0.0005,
  liquidationFeeRate: 0.0125,
  source: {
    stepSize: 'exchangeInfo MARKET_LOT_SIZE',
    minNotional: 'exchangeInfo MIN_NOTIONAL',
    maintMarginRate: 'ASSUMPTION: exchangeInfo maintMarginPercent (legacy field); the tier-1 bracket needs an API key. Commonly published tier-1 ≈ 0.4%, so 2.5% is conservative.',
    takerFeeRate: 'ASSUMPTION: Binance fee FAQ example for a regular (VIP 0) user, 0.05% taker; the live fee table did not render.',
    history: 'ASSUMPTION: today\'s rules are applied to all past hours (no public archive of historical filters was read).',
  },
};

/** Parse the public exchangeInfo symbol entry; fee is not in exchangeInfo and is kept from `base`. */
export function parseRules(info: Record<string, any>, base: FuturesRules = RULES_2026_12_03): FuturesRules {
  const f = (t: string) => (info.filters as any[]).find((x) => x.filterType === t) ?? {};
  return {
    ...base,
    symbol: info.symbol,
    stepSize: +f('MARKET_LOT_SIZE').stepSize || base.stepSize,
    minQty: +f('MARKET_LOT_SIZE').minQty || base.minQty,
    minNotional: +f('MIN_NOTIONAL').notional || base.minNotional,
    tickSize: +f('PRICE_FILTER').tickSize || base.tickSize,
    maintMarginRate: info.maintMarginPercent !== undefined ? +info.maintMarginPercent / 100 : base.maintMarginRate,
    liquidationFeeRate: info.liquidationFee !== undefined ? +info.liquidationFee : base.liquidationFeeRate,
  };
}

const decimals = (step: number) => Math.max(0, Math.round(-Math.log10(step)));
/** Largest multiple of `step` ≤ q (exact decimal result). */
export const floorTo = (q: number, step: number) => {
  const d = decimals(step);
  return +(Math.floor(q / step + 1e-9) * step).toFixed(d);
};

export interface SizingInput {
  price: number; // reference price for the order (decision: last perp close or best quote)
  equity: number; // wallet + unrealized at mark
  free: number; // collateral not posted as margin
  cap: number; // max effective exposure, notional / equity
  leverage: number; // isolated leverage setting
  rules: FuturesRules;
}

/**
 * Why an opening order was not placed. 'minimum': the smallest order Binance accepts (min qty, step, min notional)
 * is larger than the exposure cap allows at this equity. 'margin': it fits under the cap, but free collateral cannot
 * pay its isolated margin plus the opening fee. Leverage is never raised to make an order fit.
 */
export type SkipKind = 'minimum' | 'margin';

export interface Sizing {
  ok: boolean;
  reason: string | null;
  skipKind: SkipKind | null;
  price: number;
  cap: number;
  leverage: number;
  equity: number;
  free: number;
  capNotional: number; // cap × equity
  fundableNotional: number; // free / (1/leverage + fee)
  qty: number; // 0 when skipped
  notional: number;
  margin: number;
  openFee: number;
  roundTripFee: number; // open + close at the same price
  freeAfter: number; // free collateral after margin and opening fee
  minQty: number;
  minNotional: number;
  minQtyForNotional: number; // smallest step multiple whose notional ≥ minNotional at this price
  minOrderNotional: number;
  minOrderMargin: number; // margin + fee needed for that smallest valid order
}

/** Size a market opening order under the cap and free collateral. Skips (ok=false) instead of rounding up. */
export function sizeEntry(i: SizingInput): Sizing {
  const { price, equity, free, cap, leverage, rules } = i;
  const fee = rules.takerFeeRate;
  const capNotional = Math.max(0, cap * equity);
  const fundableNotional = Math.max(0, free / (1 / leverage + fee));
  const qty = floorTo(Math.min(capNotional, fundableNotional) / price, rules.stepSize);
  const minQtyForNotional = Math.max(rules.minQty, Math.ceil(rules.minNotional / price / rules.stepSize - 1e-9) * rules.stepSize);
  const minQ = +minQtyForNotional.toFixed(decimals(rules.stepSize));
  const base = {
    price,
    cap,
    leverage,
    equity,
    free,
    capNotional,
    fundableNotional,
    minQty: rules.minQty,
    minNotional: rules.minNotional,
    minQtyForNotional: minQ,
    minOrderNotional: minQ * price,
    minOrderMargin: (minQ * price) / leverage + minQ * price * fee,
  };
  const notional = qty * price;
  let reason: string | null = null;
  if (qty < rules.minQty) {
    reason =
      capNotional < rules.minQty * price
        ? `cap ${cap}× of equity ${equity.toFixed(2)} = ${capNotional.toFixed(2)} USDT buys < ${rules.minQty} BTC at ${price.toFixed(1)} (one step = ${(rules.minQty * price).toFixed(2)} USDT)`
        : `free collateral ${free.toFixed(2)} USDT cannot fund ${rules.minQty} BTC at ${leverage}× (needs ${((rules.minQty * price) / leverage + rules.minQty * price * fee).toFixed(2)} USDT incl. fee)`;
  } else if (notional < rules.minNotional - 1e-9) {
    reason = `${qty} BTC × ${price.toFixed(1)} = ${notional.toFixed(2)} USDT is below the ${rules.minNotional} USDT minimum notional; the next step (${minQ} BTC = ${(minQ * price).toFixed(2)} USDT) exceeds the ${capNotional < fundableNotional ? `${cap}× cap` : 'free collateral'}`;
  }
  if (reason) {
    const skipKind: SkipKind = base.minOrderNotional > capNotional + 1e-9 ? 'minimum' : 'margin';
    return { ...base, ok: false, reason, skipKind, qty: 0, notional: 0, margin: 0, openFee: 0, roundTripFee: 0, freeAfter: free };
  }
  const margin = notional / leverage;
  const openFee = notional * fee;
  return { ...base, ok: true, reason: null, skipKind: null, qty, notional, margin, openFee, roundTripFee: 2 * openFee, freeAfter: free - margin - openFee };
}

export type Side = 1 | -1; // +1 long, −1 short

/**
 * Isolated-margin liquidation price for a single one-way position (Binance formula with TMM = 0, UPNL = 0,
 * cum = 0): LP = (WB − side·qty·EP) / (qty·MMR − side·qty), WB = isolated wallet balance (margin + funding).
 * Returns 0 for a long that cannot be liquidated (1× long with WB ≥ notional).
 */
export function liquidationPrice(side: Side, qty: number, entry: number, isolatedWallet: number, mmr: number): number {
  const lp = (isolatedWallet - side * qty * entry) / (qty * mmr - side * qty);
  return Math.max(0, lp);
}

/** Funding paid (−) or received (+) by a position at one settlement. */
export const fundingAmount = (side: Side, qty: number, mark: number, rate: number) => -side * qty * mark * rate;
