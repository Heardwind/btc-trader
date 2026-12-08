import { RawSymbol } from './filters';

/** The narrow slice of the Binance Spot API the live engine uses. Implemented by the REST client and the simulator. */

export interface Balance {
  asset: string;
  free: number;
  locked: number;
  /** Binance's exact decimal strings (the numbers above are for arithmetic; display uses these when present). */
  freeText?: string;
  lockedText?: string;
}

export interface AccountInfo {
  canTrade: boolean;
  canWithdraw: boolean;
  canDeposit: boolean;
  accountType: string;
  permissions: string[];
  takerCommission: number; // fraction, e.g. 0.001
  makerCommission: number;
  balances: Balance[];
  uid?: number;
  /** Binance `updateTime`: exchange time of the last change reflected in this snapshot (absent if not reported). */
  updateTime?: number;
}

export interface ExchangeFill {
  tradeId: number;
  price: number;
  qty: number;
  commission: number;
  commissionAsset: string;
  time?: number;
}

export interface OrderState {
  symbol: string;
  orderId: number;
  clientOrderId: string;
  status: string; // NEW PARTIALLY_FILLED FILLED CANCELED EXPIRED REJECTED EXPIRED_IN_MATCH
  side: 'BUY' | 'SELL';
  type: string;
  price: number;
  origQty: number;
  executedQty: number;
  cummulativeQuoteQty: number;
  time?: number;
  fills?: ExchangeFill[];
}

export interface Trade {
  symbol: string;
  id: number;
  orderId: number;
  price: number;
  qty: number;
  quoteQty: number;
  commission: number;
  commissionAsset: string;
  time: number;
  isBuyer: boolean;
}

export interface NewOrder {
  symbol: string;
  side: 'BUY' | 'SELL';
  type: 'LIMIT' | 'MARKET';
  timeInForce?: 'IOC' | 'GTC' | 'FOK';
  quantity?: string;
  quoteOrderQty?: string;
  price?: string;
  newClientOrderId: string;
  /** Signed request timestamp (exchange time). Binance rejects the request if it arrives after timestamp + recvWindow. */
  timestamp?: number;
  recvWindow?: number;
}

export interface BookTicker {
  symbol: string;
  bid: number;
  ask: number;
}

export interface ApiRestrictions {
  enableReading: boolean;
  enableSpotAndMarginTrading: boolean;
  enableWithdrawals: boolean;
  enableInternalTransfer?: boolean;
  enableMargin?: boolean;
  enableFutures?: boolean;
  ipRestrict: boolean;
}

/** Binance answered with an error: the request was definitely NOT executed (4xx with a code). */
export class ExchangeRejected extends Error {
  constructor(public readonly code: number, msg: string, public readonly httpStatus?: number) {
    super(`Binance ${code}: ${msg}`);
  }
}

/** Timeout, network failure or HTTP 5xx: Binance's docs say the execution status is UNKNOWN (could have succeeded). */
export class ExchangeUnknown extends Error {}
/** The request provably never left this process (e.g. the TCP connection was refused): Binance cannot have it. */
export class ExchangeNotSent extends Error {}

export interface SpotExchange {
  readonly environment: 'sim' | 'testnet' | 'production';
  readonly hasCredentials: boolean;
  serverTime(): Promise<number>;
  /** Timestamp a signed request would carry now (exchange time). */
  requestTimestamp?(): Promise<number>;
  exchangeInfo(symbols: string[]): Promise<RawSymbol[]>;
  /** All symbols (used to discover a route for an arbitrary deposited asset). */
  allSymbols(): Promise<RawSymbol[]>;
  bookTickers(symbols: string[]): Promise<BookTicker[]>;
  avgPrice(symbol: string): Promise<number>;
  account(): Promise<AccountInfo>;
  apiRestrictions(): Promise<ApiRestrictions | null>; // null where the endpoint does not exist (testnet, sim)
  openOrders(symbol?: string): Promise<OrderState[]>;
  /** null when Binance answers "order does not exist" (-2013). */
  queryOrder(symbol: string, clientOrderId: string): Promise<OrderState | null>;
  newOrder(o: NewOrder): Promise<OrderState>;
  myTrades(symbol: string, orderId: number): Promise<Trade[]>;
}
