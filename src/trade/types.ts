import type { InstrumentLike } from '../core/instrument.js';
import type { Instrument } from '../core/types.js';
import type { Fill, FillQuery } from '../history/fill.js';

export type OrderSide = 'buy' | 'sell';
export type BrokerEnvironment = 'paper' | 'testnet' | 'live' | 'unsigned';
export type OrderType = 'market' | 'limit' | 'stop' | 'stop_limit';
/** `day` and `gtc` rest on the book; `ioc` and `fok` fill at once or cancel. */
export type TimeInForce = 'day' | 'gtc' | 'ioc' | 'fok';

/** What the agent asks for. Give `size` (base units, shares) or, for market orders, `notional` (quote currency). */
export interface OrderRequest {
  instrument: InstrumentLike;
  side: OrderSide;
  /** Default `market`, or `limit` when `limitPrice` is set. */
  type?: OrderType;
  size?: number;
  /** Amount to spend or receive in the quote currency, market orders only. */
  notional?: number;
  limitPrice?: number;
  stopPrice?: number;
  /** Default: `day` for stocks, `gtc` for crypto limit orders, `ioc` for crypto market orders. */
  timeInForce?: TimeInForce;
  /**
   * Your id for this order. Placing twice with the same id never makes two orders: the second call returns the
   * first order. Generated when missing (`tw-…`); letters, digits, `-` and `_`, at most 36 characters.
   */
  clientOrderId?: string;
  /** On-chain swaps: slippage accepted, in basis points (default and maximum: the guard's `maxSlippageBps`). */
  slippageBps?: number;
}

/** What an on-chain swap spends and receives, with the trader's caps (set by the guard). */
export interface SwapParams {
  /** Mint spent: the quote for a buy, the base for a sell. */
  inputMint: string;
  outputMint: string;
  slippageBps?: number;
  maxPriorityFeeLamports?: number;
  maxPriceImpactBps?: number;
}

/** The request after defaults and checks, as it will be sent. */
export interface NormalizedOrder {
  instrument: Instrument;
  side: OrderSide;
  type: OrderType;
  size?: number;
  notional?: number;
  limitPrice?: number;
  stopPrice?: number;
  timeInForce: TimeInForce;
  clientOrderId: string;
  /** On-chain brokers: the mints of the swap and the trader's caps. */
  swap?: SwapParams;
}

/** An on-chain transaction built for the trader's own wallet to sign (`solana` broker). */
export interface PreparedTransaction {
  network: 'solana';
  /** Base64 wire transaction, signature slot empty: hand it to the wallet (MetaMask, Phantom) to sign and send. */
  unsigned: string;
  /** The transaction is valid until the chain passes this block height (about a minute). */
  lastValidBlockHeight: number;
  /** Raw amounts: spent, expected, and least accepted after slippage. */
  inAmount: string;
  expectedOut: string;
  minOut: string;
  /** Most the transaction pays as priority fee, in lamports (plus 5 000 lamports per signature). */
  priorityFeeLamports: number;
  /** Compute units the simulation used. */
  unitsConsumed?: number;
}

export type OrderStatus = 'pending' | 'open' | 'partially_filled' | 'filled' | 'canceled' | 'expired' | 'rejected';

/** An order on the broker, the same shape for every broker. */
export interface Order {
  /** Broker id (`alpaca-paper`, `binance-testnet`, `ibkr-paper`). */
  broker: string;
  /** The broker's order id. */
  id: string;
  clientOrderId: string;
  instrument: Instrument;
  side: OrderSide;
  type: OrderType;
  status: OrderStatus;
  timeInForce?: TimeInForce;
  /** Ordered size in base units; undefined for a notional order the broker has not sized yet. */
  size?: number;
  notional?: number;
  filledSize: number;
  /** Average fill price, when something filled. */
  avgFillPrice?: number;
  limitPrice?: number;
  stopPrice?: number;
  /** Creation time, ms since the epoch (UTC). */
  createdAt: number;
  updatedAt?: number;
  /** Fills reported with the order (Binance returns them at once; Alpaca: use `fills()`). */
  fills?: Fill[];
  /** `solana` broker: the unsigned transaction waiting for the trader's signature. */
  transaction?: PreparedTransaction;
}

/** `pending`, `open` and `partially_filled` orders can still fill. */
export const isOrderOpen = (o: Pick<Order, 'status'>): boolean => o.status === 'pending' || o.status === 'open' || o.status === 'partially_filled';

/** A holding. `size` is signed: negative for a short. On a spot exchange, each non-zero balance is a position. */
export interface Position {
  broker: string;
  instrument: Instrument;
  size: number;
  avgPrice?: number;
  marketValue?: number;
  unrealizedPnl?: number;
}

export interface Balance {
  asset: string;
  free: number;
  locked: number;
}

export interface Account {
  broker: string;
  /** False for a real-money account. */
  paper: boolean;
  /** Currency of `equity` and `cash`. */
  currency: string;
  /** Total value in `currency`. On a spot exchange: balances valued at the current bid, unpriced assets left out. */
  equity: number;
  cash: number;
  buyingPower?: number;
  /** Equity at the start of the trading day, when the broker reports it (Alpaca `last_equity`). */
  dayStartEquity?: number;
  balances?: Balance[];
  /** Assets the equity could not price (spot exchanges). */
  unpriced?: string[];
  tradingBlocked?: boolean;
}

export interface OrderQuery {
  /** Default `open`. */
  status?: 'open' | 'closed' | 'all';
  /** Required by Binance for `closed` and `all`. */
  instruments?: InstrumentLike[];
  /** Earliest creation time (`1d`, a date…). */
  from?: number | string | Date;
  /** Default 100. */
  limit?: number;
}

/** Best bid and ask, used to value a market order before sending it. */
export interface BrokerQuote {
  bid: number;
  ask: number;
}

/**
 * A trading account: a sandbox (`paper`, `testnet`) or, for the `*-live` brokers, a real-money account.
 * Place orders through `guard(broker, limits)`, not directly: the guard only accepts a live broker when the
 * trader's limits say `live: true`.
 */
export interface Broker {
  readonly id: string;
  /**
   * `paper` (Alpaca, IBKR), `testnet` (Binance), `live` (real money) or `unsigned` (builds transactions the
   * trader signs in their own wallet: nothing moves without their signature).
   */
  readonly environment: BrokerEnvironment;
  /** On-chain brokers: the chain they swap on. The guard then also needs the trader's `allowedMints`. */
  readonly network?: 'solana';
  /** Host the broker sends requests to, checked against `SANDBOX_HOSTS` or `LIVE_HOSTS`. */
  readonly host: string;
  /** Broker native form of the request, checked locally (no request). */
  normalize(request: OrderRequest): NormalizedOrder;
  placeOrder(order: NormalizedOrder): Promise<Order>;
  /** Validate an order on the broker without placing it, when the broker offers it (Binance `order/test`). */
  testOrder?(order: NormalizedOrder): Promise<void>;
  getOrder(ref: { id?: string; clientOrderId?: string; instrument?: InstrumentLike }): Promise<Order | undefined>;
  listOrders(query?: OrderQuery): Promise<Order[]>;
  cancelOrder(ref: { id?: string; clientOrderId?: string; instrument?: InstrumentLike }): Promise<Order | undefined>;
  /** Cancel every open order (on Binance: of the given instruments, or of every symbol with an open order). */
  cancelAll(instruments?: InstrumentLike[]): Promise<number>;
  getPositions(): Promise<Position[]>;
  getAccount(): Promise<Account>;
  quote(instrument: InstrumentLike): Promise<BrokerQuote>;
  /** Value of one unit of size per point of price: a futures contract's multiplier (ES 50). Default 1. */
  contractMultiplier?(instrument: InstrumentLike): Promise<number>;
  /** The account's executions, in the `Fill` shape used by `roundTrips` and the rest of the history tools. */
  fills(query?: FillQuery & { instruments?: InstrumentLike[] }): Promise<Fill[]>;
}
