import { checkLimitOrder, floorToStep, roundToTick, SymbolRules } from './filters';

/**
 * Turns (holdings, prices, symbol rules, target BTC share) into the orders that move the managed account to its
 * final BTC/USDT allocation. Pure and deterministic; the engine executes the legs in order.
 *
 * Rules (docs/LIVE.md):
 *  - Managed equity = value in USDT of every managed asset (free + locked) that has a price route.
 *  - Final allocation is BTC and USDT only. Any other managed asset (e.g. a USDC deposit) is converted:
 *      directly into BTC if the target needs more BTC and a direct market exists (BTCUSDC: buy BTC with USDC),
 *      otherwise into USDT (USDCUSDT: sell USDC). No asset is sold and then bought back in the same cycle.
 *  - BTC/USDT rebalance moves BTC value to target × equity when `rebalance` is set and the gap is at least `minGap`.
 *    BTC is never bought and sold in one cycle.
 *  - Orders are LIMIT IOC at the touch ± maxSlippageBps (bounded slippage; any unfilled remainder expires and is
 *    re-planned next cycle). Every leg is checked against the live exchange filters; a leg that fails is NOT sent and
 *    is reported with the reason, then re-evaluated next cycle (e.g. after another deposit).
 */

export interface Holding {
  asset: string;
  free: number;
  locked: number;
}

export interface Ticker {
  bid: number;
  ask: number;
}

export type AssetStatus = 'core' | 'convert' | 'dust' | 'locked' | 'unsupported' | 'unmanaged';

export interface AssetView {
  asset: string;
  free: number;
  locked: number;
  managed: boolean;
  priceUsdt: number | null;
  valueUsdt: number | null;
  status: AssetStatus;
  note: string;
}

export interface Leg {
  purpose: 'conversion' | 'rebalance' | 'ladder_buy' | 'ladder_sell';
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: string;
  price: string;
  from: string;
  to: string;
  estNotionalUsdt: number;
  estFeeUsdt: number;
  maxSlippageUsdt: number;
  why: string;
  /** H4 ladder orders: the level bought, or the lot sold and its target (stored with the order). */
  ladder?: { level: number; lotId: string | null; targetPct: number | null };
}

export interface Skip {
  what: string;
  reason: string;
}

export interface PlanInput {
  holdings: Holding[];
  scope: 'dedicated' | 'allowlist';
  allowlist: string[];
  rules: Map<string, SymbolRules>; // every TRADING symbol that may be needed (keyed by symbol)
  tickers: Map<string, Ticker>;
  avgPrices?: Map<string, number>;
  targetShare: number | null; // null: keep the current share
  rebalance: boolean; // whether the BTC/USDT leg may trade this cycle
  minGap: number; // minimum |target − current| share for the BTC/USDT leg (band), 0 after a cash flow
  maxExposure: number;
  feeRate: number;
  maxSlippageBps: number;
  buyBlocked: string | null; // a risk limit forbids increasing BTC (reason)
  usdtBuffer?: number; // fraction of free quote kept back so rounding never causes "insufficient balance"
}

export interface Plan {
  assets: AssetView[];
  equityUsdt: number;
  btcValueUsdt: number;
  currentShare: number | null;
  targetShare: number | null;
  targetBtcValueUsdt: number | null;
  legs: Leg[];
  skipped: Skip[];
  waitingFor: string | null;
}

const CORE = ['BTC', 'USDT'];
const mid = (t: Ticker) => (t.bid + t.ask) / 2;

function findSymbol(rules: Map<string, SymbolRules>, base: string, quote: string) {
  const r = rules.get(`${base}${quote}`);
  return r && r.baseAsset === base && r.quoteAsset === quote && r.status === 'TRADING' ? r : null;
}

/** USDT price of one unit of `asset`, via a direct USDT market or via BTC. */
export function priceUsdt(asset: string, rules: Map<string, SymbolRules>, tickers: Map<string, Ticker>): number | null {
  if (asset === 'USDT') return 1;
  const t = (s: SymbolRules | null) => (s ? tickers.get(s.symbol) ?? null : null);
  const btcUsdt = t(findSymbol(rules, 'BTC', 'USDT'));
  if (asset === 'BTC') return btcUsdt ? mid(btcUsdt) : null;
  const direct = t(findSymbol(rules, asset, 'USDT'));
  if (direct) return mid(direct);
  const inverse = t(findSymbol(rules, 'USDT', asset));
  if (inverse) return 1 / mid(inverse);
  if (!btcUsdt) return null;
  const viaBtc = t(findSymbol(rules, asset, 'BTC'));
  if (viaBtc) return mid(viaBtc) * mid(btcUsdt);
  const btcInX = t(findSymbol(rules, 'BTC', asset));
  if (btcInX) return mid(btcUsdt) / mid(btcInX);
  return null;
}

export function planAllocation(i: PlanInput): Plan {
  const slip = i.maxSlippageBps / 1e4;
  const buffer = i.usdtBuffer ?? 0.001;
  const skipped: Skip[] = [];
  const legs: Leg[] = [];
  const managed = (a: string) => i.scope === 'dedicated' || i.allowlist.includes(a) || CORE.includes(a);

  // 1. Classify and value every holding.
  const assets: AssetView[] = i.holdings
    .filter((h) => h.free + h.locked > 0)
    .map((h) => {
      const m = managed(h.asset);
      const px = priceUsdt(h.asset, i.rules, i.tickers);
      const v: AssetView = { asset: h.asset, free: h.free, locked: h.locked, managed: m, priceUsdt: px, valueUsdt: px === null ? null : (h.free + h.locked) * px, status: 'core', note: '' };
      if (!m) return { ...v, status: 'unmanaged', note: 'outside the allowlist: not managed, not counted in equity' } as AssetView;
      if (px === null) return { ...v, status: 'unsupported', note: 'no trading route to USDT or BTC on Binance spot: left untouched, not counted in equity' } as AssetView;
      if (CORE.includes(h.asset)) return { ...v, status: 'core', note: h.locked > 0 ? `${h.locked} locked (open orders / not available): counted, not traded` : '' } as AssetView;
      if (h.free <= 0) return { ...v, status: 'locked', note: 'fully locked: counted in equity, cannot be converted until released' } as AssetView;
      return { ...v, status: 'convert', note: 'converted toward the BTC/USDT target' } as AssetView;
    });
  const inEquity = assets.filter((a) => a.managed && a.valueUsdt !== null);
  const equity = inEquity.reduce((s, a) => s + a.valueUsdt!, 0);
  const btc = assets.find((a) => a.asset === 'BTC');
  const usdt = assets.find((a) => a.asset === 'USDT');
  const btcPx = priceUsdt('BTC', i.rules, i.tickers);
  let btcValue = btc?.valueUsdt ?? 0;
  const currentShare = equity > 0 ? btcValue / equity : null;
  const target = i.targetShare === null ? currentShare : Math.min(i.targetShare, i.maxExposure);
  const targetBtc = target === null ? null : target * equity;
  if (equity <= 0) {
    return { assets, equityUsdt: 0, btcValueUsdt: 0, currentShare: null, targetShare: i.targetShare, targetBtcValueUsdt: null, legs, skipped, waitingFor: 'a deposit (managed balance is zero)' };
  }

  const tryLeg = (leg: Omit<Leg, 'estNotionalUsdt' | 'estFeeUsdt' | 'maxSlippageUsdt'>, r: SymbolRules, quoteUsdt: number) => {
    const chk = checkLimitOrder(r, leg.side, leg.quantity, leg.price, i.avgPrices?.get(r.symbol) ?? null);
    const notional = Number(leg.quantity) * Number(leg.price) * quoteUsdt;
    if (!chk.ok) {
      skipped.push({ what: `${leg.purpose} ${leg.side} ${leg.symbol} (${leg.why})`, reason: chk.reason });
      return false;
    }
    legs.push({ ...leg, estNotionalUsdt: notional, estFeeUsdt: notional * i.feeRate, maxSlippageUsdt: (notional * slip) / (1 + slip) });
    return true;
  };

  // 2. Conversions of non-core managed assets.
  let need = targetBtc === null ? 0 : targetBtc - btcValue; // USDT value of BTC still to buy (negative: to sell)
  for (const a of assets.filter((x) => x.status === 'convert')) {
    let freeX = a.free;
    const px = a.priceUsdt!;
    const routes = [findSymbol(i.rules, 'BTC', a.asset), findSymbol(i.rules, a.asset, 'BTC'), findSymbol(i.rules, a.asset, 'USDT'), findSymbol(i.rules, 'USDT', a.asset)].filter((x): x is SymbolRules => !!x);
    const minUsdt = Math.min(...routes.map((r) => r.minNotional * (r.quoteAsset === 'USDT' ? 1 : priceUsdt(r.quoteAsset, i.rules, i.tickers) ?? Infinity)));
    if (freeX * px < minUsdt) {
      a.status = 'dust';
      a.note = `${(freeX * px).toFixed(2)} USDT worth: below the ${minUsdt.toFixed(0)} USDT minimum order of every route; counted in equity, converted once more arrives`;
      continue;
    }
    const btcX = findSymbol(i.rules, 'BTC', a.asset); // e.g. BTCUSDC: buy BTC paying X
    const xBtc = findSymbol(i.rules, a.asset, 'BTC'); // e.g. ETHBTC: sell X for BTC
    if (need > 0 && i.buyBlocked === null && (btcX || xBtc)) {
      const spendUsdt = Math.min(need, freeX * px);
      if (btcX) {
        const t = i.tickers.get(btcX.symbol)!;
        const limit = roundToTick(t.ask * (1 + slip), btcX.tickSize, 'up');
        const qty = floorToStep((spendUsdt / px) * (1 - buffer) / Number(limit), btcX.stepSize);
        if (tryLeg({ purpose: 'conversion', symbol: btcX.symbol, side: 'BUY', quantity: qty, price: limit, from: a.asset, to: 'BTC', why: `${a.asset} → BTC directly (target needs more BTC)` }, btcX, px)) {
          freeX -= Number(qty) * Number(limit);
          need -= Number(qty) * Number(limit) * px;
          btcValue += Number(qty) * Number(limit) * px;
        }
      } else if (xBtc) {
        const t = i.tickers.get(xBtc.symbol)!;
        const limit = roundToTick(t.bid * (1 - slip), xBtc.tickSize, 'down');
        const qty = floorToStep(spendUsdt / px, xBtc.stepSize);
        if (tryLeg({ purpose: 'conversion', symbol: xBtc.symbol, side: 'SELL', quantity: qty, price: limit, from: a.asset, to: 'BTC', why: `${a.asset} → BTC directly (target needs more BTC)` }, xBtc, btcPx ?? 0)) {
          freeX -= Number(qty);
          need -= Number(qty) * px;
          btcValue += Number(qty) * px;
        }
      }
    }
    if (freeX * px < 1e-9) continue;
    const xUsdt = findSymbol(i.rules, a.asset, 'USDT');
    const usdtX = findSymbol(i.rules, 'USDT', a.asset);
    if (xUsdt) {
      const t = i.tickers.get(xUsdt.symbol)!;
      const limit = roundToTick(t.bid * (1 - slip), xUsdt.tickSize, 'down');
      tryLeg({ purpose: 'conversion', symbol: xUsdt.symbol, side: 'SELL', quantity: floorToStep(freeX, xUsdt.stepSize), price: limit, from: a.asset, to: 'USDT', why: `${a.asset} → USDT (final allocation is BTC/USDT)` }, xUsdt, 1);
    } else if (usdtX) {
      const t = i.tickers.get(usdtX.symbol)!;
      const limit = roundToTick(t.ask * (1 + slip), usdtX.tickSize, 'up');
      tryLeg({ purpose: 'conversion', symbol: usdtX.symbol, side: 'BUY', quantity: floorToStep((freeX * (1 - buffer)) / Number(limit), usdtX.stepSize), price: limit, from: a.asset, to: 'USDT', why: `${a.asset} → USDT (final allocation is BTC/USDT)` }, usdtX, px);
    } else {
      skipped.push({ what: `convert ${a.asset}`, reason: 'no direct USDT market; converted to BTC only when the target needs more BTC' });
    }
  }

  // 3. BTC/USDT rebalance.
  const btcUsdt = findSymbol(i.rules, 'BTC', 'USDT');
  let waitingFor: string | null = null;
  if (target === null) waitingFor = 'a valid strategy target (inputs incomplete); holding the current allocation';
  else if (!btcUsdt || !btcPx) waitingFor = 'BTCUSDT market data';
  else if (!i.rebalance) waitingFor = null;
  else {
    const gapShare = need / equity;
    const t = i.tickers.get(btcUsdt.symbol)!;
    if (Math.abs(gapShare) < i.minGap) {
      waitingFor = `the next daily close: current BTC share ${((btcValue / equity) * 100).toFixed(1)} % is within ${(i.minGap * 100).toFixed(0)} points of the ${(target * 100).toFixed(1)} % target`;
    } else if (need > 0) {
      if (i.buyBlocked) {
        skipped.push({ what: `buy ${need.toFixed(2)} USDT of BTC`, reason: i.buyBlocked });
        waitingFor = `the buy block to clear (${i.buyBlocked})`;
      } else {
        const limit = roundToTick(t.ask * (1 + slip), btcUsdt.tickSize, 'up');
        const budget = Math.min(need, (usdt?.free ?? 0) * (1 - buffer));
        const qty = floorToStep(budget / Number(limit), btcUsdt.stepSize);
        if (!tryLeg({ purpose: 'rebalance', symbol: 'BTCUSDT', side: 'BUY', quantity: qty, price: limit, from: 'USDT', to: 'BTC', why: `raise BTC from ${((btcValue / equity) * 100).toFixed(1)} % to ${(target * 100).toFixed(1)} %` }, btcUsdt, 1)) {
          waitingFor = `more USDT: the ${budget.toFixed(2)} USDT order needed is below the ${btcUsdt.minNotional} USDT exchange minimum`;
        }
      }
    } else if (need < 0) {
      const limit = roundToTick(t.bid * (1 - slip), btcUsdt.tickSize, 'down');
      const qty = floorToStep(Math.min(-need / mid(t), btc?.free ?? 0), btcUsdt.stepSize);
      if (!tryLeg({ purpose: 'rebalance', symbol: 'BTCUSDT', side: 'SELL', quantity: qty, price: limit, from: 'BTC', to: 'USDT', why: `lower BTC from ${((btcValue / equity) * 100).toFixed(1)} % to ${(target * 100).toFixed(1)} %` }, btcUsdt, 1)) {
        waitingFor = `a larger position change: selling ${(-need).toFixed(2)} USDT of BTC is below the ${btcUsdt.minNotional} USDT exchange minimum`;
      }
    }
  }
  if (!waitingFor && !legs.length && skipped.length) waitingFor = skipped.map((s) => `${s.what}: ${s.reason}`).join('; ');
  return { assets, equityUsdt: equity, btcValueUsdt: btc?.valueUsdt ?? 0, currentShare, targetShare: target, targetBtcValueUsdt: targetBtc, legs, skipped, waitingFor };
}
