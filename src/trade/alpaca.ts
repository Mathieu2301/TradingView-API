import { NotSupportedError, ProviderError } from '../core/errors.js';
import type { HttpClient, HttpMethod, Query } from '../core/http.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { Instrument } from '../core/types.js';
import { isoMs, isRecord, num } from '../core/util.js';
import type { Fill, FillQuery } from '../history/fill.js';
import { parseVenueSymbol } from '../history/fill.js';
import { alpacaFills } from '../history/import/alpaca.js';
import { client, credential, type ImportOptions } from '../history/import/common.js';
import { resolveTime } from '../series/time.js';
import { assertHost, compact, decimal, isLiveEngine, normalizeRequest, placeOnce } from './common.js';
import type { Account, Broker, BrokerQuote, NormalizedOrder, Order, OrderQuery, OrderRequest, OrderStatus, OrderType, Position, TimeInForce } from './types.js';

const ID = 'alpaca-paper';
const PAPER = 'https://paper-api.alpaca.markets';
const LIVE = 'https://api.alpaca.markets';
const DATA = 'https://data.alpaca.markets';

export interface AlpacaPaperOptions extends Omit<ImportOptions, 'from' | 'to' | 'onPage'> {
  /** Paper key id (default `APCA_API_KEY_ID`). Paper and live keys are different: use the paper one. */
  keyId?: string;
  /** Default `APCA_API_SECRET_KEY`. */
  secretKey?: string;
  /** Market data base URL, for quotes (default https://data.alpaca.markets). */
  dataUrl?: string;
  /** Stock quotes feed (default `iex`). */
  feed?: string;
}

const STATUS: Record<string, OrderStatus> = {
  pending_new: 'pending',
  accepted: 'pending',
  accepted_for_bidding: 'pending',
  new: 'open',
  held: 'open',
  calculated: 'open',
  stopped: 'open',
  suspended: 'open',
  done_for_day: 'open',
  pending_cancel: 'open',
  pending_replace: 'open',
  partially_filled: 'partially_filled',
  filled: 'filled',
  canceled: 'canceled',
  replaced: 'canceled',
  expired: 'expired',
  rejected: 'rejected',
};

const optNum = (v: unknown, field: string): number | undefined => (v === null || v === undefined || v === '' ? undefined : num(v, field, ID));

function assetClassOf(row: Record<string, unknown>): 'crypto' | 'stock' {
  return row.asset_class === 'crypto' || (typeof row.symbol === 'string' && row.symbol.includes('/')) ? 'crypto' : 'stock';
}

const TIFS = ['day', 'gtc', 'ioc', 'fok'];
const TYPES = ['market', 'limit', 'stop', 'stop_limit'];

/** Alpaca order object to an Order. */
export function alpacaOrder(row: unknown): Order {
  if (!isRecord(row) || typeof row.id !== 'string' || typeof row.symbol !== 'string') throw new ProviderError('alpaca-paper: unexpected order payload', { provider: ID });
  const type = String(row.type ?? row.order_type);
  const tif = String(row.time_in_force);
  return compact({
    broker: ID,
    id: row.id,
    clientOrderId: String(row.client_order_id ?? ''),
    instrument: parseVenueSymbol(row.symbol, { assetClass: assetClassOf(row) }),
    side: row.side === 'sell' ? 'sell' : 'buy',
    type: (TYPES.includes(type) ? type : 'market') as OrderType,
    status: STATUS[String(row.status)] ?? 'open',
    timeInForce: TIFS.includes(tif) ? (tif as TimeInForce) : undefined,
    size: optNum(row.qty, 'qty'),
    notional: optNum(row.notional, 'notional'),
    filledSize: optNum(row.filled_qty, 'filled_qty') ?? 0,
    avgFillPrice: optNum(row.filled_avg_price, 'filled_avg_price'),
    limitPrice: optNum(row.limit_price, 'limit_price'),
    stopPrice: optNum(row.stop_price, 'stop_price'),
    createdAt: isoMs(row.created_at ?? row.submitted_at, 'created_at', ID),
    updatedAt: typeof row.updated_at === 'string' ? isoMs(row.updated_at, 'updated_at', ID) : undefined,
  });
}

/** Alpaca position object to a Position (negative size for a short). */
export function alpacaPosition(row: unknown): Position {
  if (!isRecord(row) || typeof row.symbol !== 'string') throw new ProviderError('alpaca-paper: unexpected position payload', { provider: ID });
  const qty = Math.abs(num(row.qty, 'qty', ID));
  const mv = optNum(row.market_value, 'market_value');
  const pnl = optNum(row.unrealized_pl, 'unrealized_pl');
  return {
    broker: ID,
    instrument: parseVenueSymbol(row.symbol, { assetClass: assetClassOf(row) }),
    size: row.side === 'short' ? -qty : qty,
    avgPrice: num(row.avg_entry_price, 'avg_entry_price', ID),
    ...(mv !== undefined ? { marketValue: mv } : {}),
    ...(pnl !== undefined ? { unrealizedPnl: pnl } : {}),
  };
}

/** Alpaca account object to an Account. */
export function alpacaAccount(row: unknown): Account {
  if (!isRecord(row)) throw new ProviderError('alpaca-paper: unexpected account payload', { provider: ID });
  const last = optNum(row.last_equity, 'last_equity');
  const bp = optNum(row.buying_power, 'buying_power');
  return {
    broker: ID,
    paper: true,
    currency: typeof row.currency === 'string' ? row.currency : 'USD',
    equity: num(row.equity, 'equity', ID),
    cash: num(row.cash, 'cash', ID),
    ...(bp !== undefined ? { buyingPower: bp } : {}),
    ...(last !== undefined ? { dayStartEquity: last } : {}),
    tradingBlocked: row.trading_blocked === true || row.account_blocked === true || (typeof row.status === 'string' && row.status !== 'ACTIVE'),
  };
}

/** Request body of POST /v2/orders. */
export function alpacaOrderBody(order: NormalizedOrder): Record<string, string> {
  return {
    symbol: alpacaSymbol(order.instrument),
    side: order.side,
    type: order.type,
    time_in_force: order.timeInForce,
    client_order_id: order.clientOrderId,
    ...(order.size !== undefined ? { qty: decimal(order.size) } : {}),
    ...(order.notional !== undefined ? { notional: decimal(order.notional) } : {}),
    ...(order.limitPrice !== undefined ? { limit_price: decimal(order.limitPrice) } : {}),
    ...(order.stopPrice !== undefined ? { stop_price: decimal(order.stopPrice) } : {}),
  };
}

function alpacaSymbol(inst: Instrument): string {
  if (inst.native) return inst.native;
  if (inst.assetClass === 'crypto') return `${inst.base}/${inst.quote}`;
  if (inst.assetClass === 'stock') return inst.base;
  throw new NotSupportedError(`alpaca-paper: ${inst.assetClass} instruments are not traded on Alpaca (got ${inst.symbol})`, { provider: ID });
}

/** Alpaca answers 403 with a message to an order it rejects (buying power, shorting); bad keys get `forbidden`. */
const notAuth = (status: number, body: unknown) =>
  status === 403 && isRecord(body) && typeof body.message === 'string' && !/^(forbidden|unauthori[sz]ed)\.?$/i.test(body.message.trim());

const isDuplicate = (error: unknown) => error instanceof ProviderError && error.status === 422 && /client_order_id/i.test(error.message);

/**
 * Alpaca paper trading account (https://paper-api.alpaca.markets, Trading API v2), with the paper key in
 * `APCA_API_KEY_ID` / `APCA_API_SECRET_KEY`. Orders fill against simulated executions, no money is involved.
 * Place orders through `guard()`.
 */
export class AlpacaPaperBroker implements Broker {
  readonly id = ID;
  readonly environment = 'paper' as const;
  readonly host: string;
  private readonly http: HttpClient;
  private readonly data: HttpClient;
  private readonly headers: Record<string, string>;
  private readonly options: AlpacaPaperOptions;
  private readonly live: boolean;

  constructor(options: AlpacaPaperOptions = {}) {
    this.live = isLiveEngine(options);
    const [id, base, keyVar, secretVar, what] = this.live
      ? ['alpaca-live', LIVE, 'ALPACA_LIVE_API_KEY_ID', 'ALPACA_LIVE_API_SECRET_KEY', 'a trading key of your live Alpaca account']
      : [ID, PAPER, 'APCA_API_KEY_ID', 'APCA_API_SECRET_KEY', 'the key of an Alpaca paper account'];
    this.host = assertHost(id, options.baseUrl ?? base, this.live ? 'live' : 'sandbox');
    this.options = options;
    this.headers = {
      'APCA-API-KEY-ID': credential(id, options.keyId, keyVar, 'keyId', what),
      'APCA-API-SECRET-KEY': credential(id, options.secretKey, secretVar, 'secretKey', what),
    };
    // Trading API: 200 requests per minute per account.
    this.http = client(id, base, options, { capacity: 10, refillPerSecond: 3 }, undefined, notAuth);
    this.data = client(ID, DATA, { ...options, baseUrl: options.dataUrl ?? DATA }, { capacity: 10, refillPerSecond: 3 });
  }

  private async call<T = unknown>(method: HttpMethod, path: string, init: { query?: Query; body?: unknown; retries?: number } = {}): Promise<T> {
    const { data } = await this.http.send<T>(path, {
      method,
      headers: { ...this.headers, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(init.query ? { query: init.query } : {}),
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      ...(init.retries !== undefined ? { retries: init.retries } : {}),
      ...(this.options.signal ? { signal: this.options.signal } : {}),
    });
    return data;
  }

  normalize(request: OrderRequest): NormalizedOrder {
    const order = normalizeRequest(request, (_type, crypto) => (crypto ? 'gtc' : 'day'));
    alpacaSymbol(order.instrument);
    const crypto = order.instrument.assetClass === 'crypto';
    // Alpaca crypto: market, limit and stop_limit, gtc or ioc. Stock notional orders: market and day only.
    if (crypto && order.type === 'stop') throw new NotSupportedError('alpaca-paper: no stop orders on crypto (use stop_limit)', { provider: ID });
    if (crypto && order.timeInForce !== 'gtc' && order.timeInForce !== 'ioc') throw new NotSupportedError('alpaca-paper: crypto orders are gtc or ioc', { provider: ID });
    if (!crypto && order.notional !== undefined && order.timeInForce !== 'day') throw new NotSupportedError('alpaca-paper: notional stock orders are day orders', { provider: ID });
    return order;
  }

  async placeOrder(order: NormalizedOrder): Promise<Order> {
    return placeOnce(
      async () => alpacaOrder(await this.call('POST', '/v2/orders', { body: alpacaOrderBody(order), retries: 0 })),
      () => this.getOrder({ clientOrderId: order.clientOrderId }),
      isDuplicate,
    );
  }

  async getOrder(ref: { id?: string; clientOrderId?: string }): Promise<Order | undefined> {
    try {
      if (ref.id) return alpacaOrder(await this.call('GET', `/v2/orders/${encodeURIComponent(ref.id)}`));
      if (ref.clientOrderId) return alpacaOrder(await this.call('GET', '/v2/orders:by_client_order_id', { query: { client_order_id: ref.clientOrderId } }));
    } catch (error) {
      if (error instanceof ProviderError && error.status === 404) return undefined;
      throw error;
    }
    throw new ProviderError('alpaca-paper: getOrder needs id or clientOrderId', { provider: ID });
  }

  async listOrders(query: OrderQuery = {}): Promise<Order[]> {
    // The `symbols` filter takes crypto pairs without the slash (`BTCUSD`).
    const symbols = query.instruments?.map((i) => alpacaSymbol(toInstrument(i)).replace('/', '')).join(',');
    const data = await this.call<unknown>('GET', '/v2/orders', {
      query: {
        status: query.status ?? 'open',
        limit: Math.min(query.limit ?? 100, 500),
        direction: 'desc',
        ...(query.from !== undefined ? { after: new Date(resolveTime(query.from, Date.now())).toISOString() } : {}),
        ...(symbols ? { symbols } : {}),
      },
    });
    if (!Array.isArray(data)) throw new ProviderError('alpaca-paper: unexpected orders payload', { provider: ID });
    return data.map(alpacaOrder);
  }

  async cancelOrder(ref: { id?: string; clientOrderId?: string }): Promise<Order | undefined> {
    const order = await this.getOrder(ref);
    if (!order) return undefined;
    await this.call('DELETE', `/v2/orders/${encodeURIComponent(order.id)}`);
    return (await this.getOrder({ id: order.id })) ?? order;
  }

  async cancelAll(): Promise<number> {
    const data = await this.call<unknown>('DELETE', '/v2/orders');
    return Array.isArray(data) ? data.length : 0;
  }

  async getPositions(): Promise<Position[]> {
    const data = await this.call<unknown>('GET', '/v2/positions');
    if (!Array.isArray(data)) throw new ProviderError('alpaca-paper: unexpected positions payload', { provider: ID });
    return data.map(alpacaPosition);
  }

  async getAccount(): Promise<Account> {
    return alpacaAccount(await this.call('GET', '/v2/account'));
  }

  async quote(input: InstrumentLike): Promise<BrokerQuote> {
    const inst = toInstrument(input);
    const symbol = alpacaSymbol(inst);
    const headers = this.headers;
    if (inst.assetClass === 'crypto') {
      const body = await this.data.get<unknown>('/v1beta3/crypto/us/latest/quotes', { symbols: symbol }, { headers });
      const q = isRecord(body) && isRecord(body.quotes) ? body.quotes[symbol] : undefined;
      if (!isRecord(q)) throw new ProviderError(`alpaca-paper: no quote for ${symbol}`, { provider: ID });
      return { bid: num(q.bp, 'bp', ID), ask: num(q.ap, 'ap', ID) };
    }
    const body = await this.data.get<unknown>(`/v2/stocks/${encodeURIComponent(symbol)}/snapshot`, { feed: this.options.feed ?? 'iex' }, { headers });
    if (!isRecord(body)) throw new ProviderError(`alpaca-paper: no quote for ${symbol}`, { provider: ID });
    const q = isRecord(body.latestQuote) ? body.latestQuote : {};
    const last = isRecord(body.latestTrade) ? optNum(body.latestTrade.p, 'p') : undefined;
    // Outside market hours the IEX quote is often empty: fall back to the last trade.
    const bid = optNum(q.bp, 'bp') || last;
    const ask = optNum(q.ap, 'ap') || last;
    if (!bid || !ask) throw new ProviderError(`alpaca-paper: no quote for ${symbol}`, { provider: ID });
    return { bid, ask };
  }

  async fills(query: FillQuery = {}): Promise<Fill[]> {
    const fills = await alpacaFills({
      ...this.options,
      ...query,
      paper: !this.live,
      keyId: this.headers['APCA-API-KEY-ID']!,
      secretKey: this.headers['APCA-API-SECRET-KEY']!,
    });
    return fills.map((f) => ({ ...f, provider: ID }));
  }
}
