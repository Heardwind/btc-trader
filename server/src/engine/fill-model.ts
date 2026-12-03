import type { Book } from '../market/clients';

export const STEP_SIZE = 0.00001; // Binance BTCUSDT LOT_SIZE step
export const MIN_NOTIONAL = 5; // Binance BTCUSDT NOTIONAL minimum (USDT)

export interface SimFill {
  side: 'BUY' | 'SELL';
  qty: number; // BTC gross
  price: number; // average fill price incl. modeled slippage
  quoteQty: number; // USDT gross
  fee: number;
  feeAsset: 'BTC' | 'USDT';
  feeUsdt: number;
  btcDelta: number;
  usdtDelta: number;
}

const floorStep = (q: number) => Math.floor(q / STEP_SIZE + 1e-9) / 1e5; // exact 5-decimal lot

/** Volume-weighted price to take `qty` from one side of the book. Null if depth is insufficient. */
export function walkBook(levels: [number, number][], qty: number): number | null {
  let remaining = qty;
  let cost = 0;
  for (const [p, q] of levels) {
    const take = Math.min(q, remaining);
    cost += take * p;
    remaining -= take;
    if (remaining <= 1e-12) return cost / qty;
  }
  return null;
}

/**
 * Binance spot fee convention without BNB: on a BUY the fee is deducted from the BTC received,
 * on a SELL from the USDT received.
 */
export function settle(side: 'BUY' | 'SELL', qty: number, price: number, feeBps: number): SimFill {
  const quoteQty = qty * price;
  if (side === 'BUY') {
    const fee = (qty * feeBps) / 1e4;
    return { side, qty, price, quoteQty, fee, feeAsset: 'BTC', feeUsdt: fee * price, btcDelta: qty - fee, usdtDelta: -quoteQty };
  }
  const fee = (quoteQty * feeBps) / 1e4;
  return { side, qty, price, quoteQty, fee, feeAsset: 'USDT', feeUsdt: fee, btcDelta: -qty, usdtDelta: quoteQty - fee };
}

/** Market buy spending at most `budgetUsdt`, filled by walking the live ask side plus extra slippage. */
export function simulateBookBuy(book: Book, budgetUsdt: number, feeBps: number, extraSlipBps: number): SimFill | { error: string } {
  const best = book.asks[0]?.[0];
  if (!best) return { error: 'empty ask side' };
  let qty = floorStep(budgetUsdt / (best * (1 + extraSlipBps / 1e4)));
  for (let i = 0; i < 50 && qty > 0; i++) {
    const vwap = walkBook(book.asks, qty);
    if (vwap === null) return { error: 'insufficient ask depth in snapshot' };
    const price = vwap * (1 + extraSlipBps / 1e4);
    if (qty * price <= budgetUsdt + 1e-9) {
      if (qty * price < MIN_NOTIONAL) return { error: `notional below ${MIN_NOTIONAL} USDT` };
      return settle('BUY', qty, price, feeBps);
    }
    qty = floorStep(qty - STEP_SIZE);
  }
  return { error: 'could not size order within budget' };
}

/** Market sell of `qtyBtc` (floored to step) into the live bid side plus extra slippage. */
export function simulateBookSell(book: Book, qtyBtc: number, feeBps: number, extraSlipBps: number): SimFill | { error: string } {
  const qty = floorStep(qtyBtc);
  if (qty <= 0) return { error: 'quantity rounds to zero' };
  const vwap = walkBook(book.bids, qty);
  if (vwap === null) return { error: 'insufficient bid depth in snapshot' };
  const price = vwap * (1 - extraSlipBps / 1e4);
  if (qty * price < MIN_NOTIONAL) return { error: `notional below ${MIN_NOTIONAL} USDT` };
  return settle('SELL', qty, price, feeBps);
}

/** A position worth less than the exchange minimum notional cannot be sold; treat as dust/flat. */
export const isFlat = (btc: number, price: number) => floorStep(btc) * price < MIN_NOTIONAL;

export { floorStep };
