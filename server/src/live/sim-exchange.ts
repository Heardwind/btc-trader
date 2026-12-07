import { floorToStep, parseSymbol, RawSymbol, SymbolRules } from './filters';
import { AccountInfo, BookTicker, ExchangeRejected, ExchangeUnknown, NewOrder, OrderState, SpotExchange, Trade } from './exchange';

/**
 * Deterministic in-memory Binance spot account for tests and the scripted verification. It enforces the same
 * LOT_SIZE / PRICE_FILTER / NOTIONAL filters and balance checks as Binance, charges the taker fee on the received
 * asset, and can inject the failure modes live execution must survive: partial fills, an order that is accepted
 * but whose acknowledgment is lost, and a request that never arrives.
 */

const sym = (symbol: string, base: string, quote: string, step: string, tick: string, minNotional: number): RawSymbol => ({
  symbol, status: 'TRADING', baseAsset: base, quoteAsset: quote, orderTypes: ['LIMIT', 'MARKET'], quoteOrderQtyMarketAllowed: true,
  filters: [
    { filterType: 'PRICE_FILTER', minPrice: tick, maxPrice: '1000000.00', tickSize: tick },
    { filterType: 'LOT_SIZE', minQty: step, maxQty: '9000.00000000', stepSize: step },
    { filterType: 'MARKET_LOT_SIZE', minQty: '0', maxQty: '100.00000000', stepSize: '0' },
    { filterType: 'NOTIONAL', minNotional: String(minNotional), applyMinToMarket: true, maxNotional: '9000000.00', applyMaxToMarket: false, avgPriceMins: 5 },
    { filterType: 'PERCENT_PRICE_BY_SIDE', bidMultiplierUp: '1.2', bidMultiplierDown: '0.5', askMultiplierUp: '2', askMultiplierDown: '0.8', avgPriceMins: 5 },
  ],
});

/** Step, tick, minimum notional and PERCENT_PRICE_BY_SIDE as read from mainnet exchangeInfo on 2026-12-07. */
export const SIM_SYMBOLS: RawSymbol[] = [
  sym('BTCUSDT', 'BTC', 'USDT', '0.00001000', '0.01000000', 5),
  sym('BTCUSDC', 'BTC', 'USDC', '0.00001000', '0.01000000', 5),
  sym('USDCUSDT', 'USDC', 'USDT', '1.00000000', '0.00001000', 5),
  sym('ETHUSDT', 'ETH', 'USDT', '0.00010000', '0.01000000', 5),
];

export class SimExchange implements SpotExchange {
  readonly environment = 'sim' as const;
  readonly hasCredentials = true;
  balances = new Map<string, { free: number; locked: number }>();
  books = new Map<string, { bid: number; ask: number }>();
  orders: (OrderState & { trades: Trade[] })[] = [];
  takerFee = 0.001;
  private nextOrderId = 1000;
  private nextTradeId = 50_000;
  /** Fraction of the next order's quantity that the book can fill (IOC remainder expires). */
  nextFillFraction: number | null = null;
  /** The next newOrder is executed by the exchange but the response is lost (timeout). */
  loseNextAck = false;
  /** The next newOrder never reaches the exchange (timeout before acceptance). */
  dropNextRequest = false;
  calls: string[] = [];
  symbols: RawSymbol[] = SIM_SYMBOLS;

  private rules(symbol: string): SymbolRules {
    const s = this.symbols.find((x) => x.symbol === symbol);
    if (!s) throw new ExchangeRejected(-1121, 'Invalid symbol.');
    return parseSymbol(s);
  }

  deposit(asset: string, amount: number) {
    const b = this.balances.get(asset) ?? { free: 0, locked: 0 };
    b.free += amount;
    this.balances.set(asset, b);
  }

  setBook(symbol: string, mid: number, spreadBps = 1) {
    this.books.set(symbol, { bid: mid * (1 - spreadBps / 2e4), ask: mid * (1 + spreadBps / 2e4) });
  }

  async serverTime() {
    return Date.now();
  }
  async exchangeInfo(symbols: string[]) {
    return this.symbols.filter((s) => symbols.includes(s.symbol));
  }
  async allSymbols() {
    return this.symbols;
  }
  async bookTickers(symbols: string[]): Promise<BookTicker[]> {
    return symbols.filter((s) => this.books.has(s)).map((s) => ({ symbol: s, ...this.books.get(s)! }));
  }
  async avgPrice(symbol: string) {
    const b = this.books.get(symbol)!;
    return (b.bid + b.ask) / 2;
  }
  async account(): Promise<AccountInfo> {
    this.calls.push('account');
    return {
      canTrade: true, canWithdraw: false, canDeposit: true, accountType: 'SPOT', permissions: ['SPOT'], takerCommission: this.takerFee, makerCommission: this.takerFee,
      balances: [...this.balances.entries()].filter(([, b]) => b.free + b.locked > 0).map(([asset, b]) => ({ asset, free: b.free, locked: b.locked })),
    };
  }
  async apiRestrictions() {
    return null;
  }
  async openOrders() {
    return this.orders.filter((o) => o.status === 'NEW' || o.status === 'PARTIALLY_FILLED').map(({ trades, ...o }) => o);
  }
  async queryOrder(symbol: string, clientOrderId: string) {
    this.calls.push(`query:${clientOrderId}`);
    const o = [...this.orders].reverse().find((x) => x.symbol === symbol && x.clientOrderId === clientOrderId);
    if (!o) return null;
    const { trades, ...rest } = o;
    return rest;
  }
  async myTrades(symbol: string, orderId: number) {
    return this.orders.find((o) => o.symbol === symbol && o.orderId === orderId)?.trades ?? [];
  }

  async newOrder(o: NewOrder): Promise<OrderState> {
    this.calls.push(`order:${o.newClientOrderId}`);
    if (this.dropNextRequest) {
      this.dropNextRequest = false;
      throw new ExchangeUnknown('POST /api/v3/order: no response within 10000 ms (simulated: request lost before reaching Binance)');
    }
    const r = this.rules(o.symbol);
    if (this.orders.some((x) => x.clientOrderId === o.newClientOrderId && (x.status === 'NEW' || x.status === 'PARTIALLY_FILLED'))) {
      throw new ExchangeRejected(-2010, 'Duplicate order sent.');
    }
    const book = this.books.get(o.symbol)!;
    const qty = Number(o.quantity);
    const price = Number(o.price);
    if (o.type !== 'LIMIT' || o.timeInForce !== 'IOC') throw new ExchangeRejected(-1013, 'simulator supports LIMIT IOC only');
    const steps = qty / Number(r.stepSize);
    if (!(qty > 0) || Math.abs(steps - Math.round(steps)) > 1e-6) throw new ExchangeRejected(-1013, 'Filter failure: LOT_SIZE');
    if (qty * price < r.minNotional) throw new ExchangeRejected(-1013, 'Filter failure: NOTIONAL');
    const base = this.balances.get(r.baseAsset) ?? { free: 0, locked: 0 };
    const quote = this.balances.get(r.quoteAsset) ?? { free: 0, locked: 0 };
    if (o.side === 'BUY' && quote.free + 1e-9 < qty * price) throw new ExchangeRejected(-2010, 'Account has insufficient balance for requested action.');
    if (o.side === 'SELL' && base.free + 1e-12 < qty) throw new ExchangeRejected(-2010, 'Account has insufficient balance for requested action.');

    const crosses = o.side === 'BUY' ? price >= book.ask : price <= book.bid;
    const frac = this.nextFillFraction ?? 1;
    this.nextFillFraction = null;
    const execQty = crosses ? Number(floorToStep(qty * frac, r.stepSize)) : 0;
    const px = o.side === 'BUY' ? book.ask : book.bid;
    const trades: Trade[] = [];
    if (execQty > 0) {
      const quoteQty = execQty * px;
      const commission = o.side === 'BUY' ? execQty * this.takerFee : quoteQty * this.takerFee;
      const commissionAsset = o.side === 'BUY' ? r.baseAsset : r.quoteAsset;
      if (o.side === 'BUY') {
        quote.free -= quoteQty;
        base.free += execQty - commission;
      } else {
        base.free -= execQty;
        quote.free += quoteQty - commission;
      }
      this.balances.set(r.baseAsset, base);
      this.balances.set(r.quoteAsset, quote);
      trades.push({ symbol: o.symbol, id: this.nextTradeId++, orderId: this.nextOrderId, price: px, qty: execQty, quoteQty, commission, commissionAsset, time: Date.now(), isBuyer: o.side === 'BUY' });
    }
    const state: OrderState & { trades: Trade[] } = {
      symbol: o.symbol, orderId: this.nextOrderId++, clientOrderId: o.newClientOrderId, side: o.side, type: o.type, price,
      status: execQty === 0 ? 'EXPIRED' : execQty < qty ? 'EXPIRED' : 'FILLED', // IOC: any unfilled remainder expires
      origQty: qty, executedQty: execQty, cummulativeQuoteQty: trades.reduce((a, t) => a + t.quoteQty, 0), time: Date.now(),
      fills: trades.map((t) => ({ tradeId: t.id, price: t.price, qty: t.qty, commission: t.commission, commissionAsset: t.commissionAsset })), trades,
    };
    this.orders.push(state);
    if (this.loseNextAck) {
      this.loseNextAck = false;
      throw new ExchangeUnknown('POST /api/v3/order: no response within 10000 ms (simulated: accepted and executed, acknowledgment lost)');
    }
    const { trades: _t, ...ret } = state;
    return ret;
  }
}
