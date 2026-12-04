import { systemClock, type Clock } from '../core/clock.js';
import { InvalidArgumentError, NotSupportedError, ProviderError } from '../core/errors.js';
import type { HttpClient, HttpMethod } from '../core/http.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { Instrument } from '../core/types.js';
import { isRecord, num } from '../core/util.js';
import { parseVenueSymbol, type Fill, type FillQuery } from '../history/fill.js';
import { binanceFills, binanceSignature } from '../history/import/binance.js';
import { client, credential, type ImportOptions } from '../history/import/common.js';
import { resolveTime } from '../series/time.js';
import { assertHost, compact, decimal, isLiveEngine, normalizeRequest, placeOnce } from './common.js';
import type { Account, Balance, Broker, BrokerQuote, NormalizedOrder, Order, OrderQuery, OrderRequest, OrderStatus, OrderType, Position, TimeInForce } from './types.js';

const ID = 'binance-testnet';
const TESTNET = 'https://testnet.binance.vision';
const LIVE = 'https://api.binance.com';

export interface BinanceTestnetOptions extends Omit<ImportOptions, 'from' | 'to' | 'onPage'> {
  /** Testnet key (default `BINANCE_TESTNET_API_KEY`), made on testnet.binance.vision. A real Binance key does not work there. */
  apiKey?: string;
  /** Default `BINANCE_TESTNET_API_SECRET` (HMAC key). */
  apiSecret?: string;
  /** Default 5000 ms. */
  recvWindow?: number;
  /** Asset the account is valued in (default `USDT`). */
  valuationAsset?: string;
}

const STATUS: Record<string, OrderStatus> = {
  PENDING_NEW: 'pending',
  NEW: 'open',
  PENDING_CANCEL: 'open',
  PARTIALLY_FILLED: 'partially_filled',
  FILLED: 'filled',
  CANCELED: 'canceled',
  REJECTED: 'rejected',
  EXPIRED: 'expired',
  EXPIRED_IN_MATCH: 'expired',
};

const TYPES: Record<string, OrderType> = {
  MARKET: 'market',
  LIMIT: 'limit',
  LIMIT_MAKER: 'limit',
  STOP_LOSS: 'stop',
  TAKE_PROFIT: 'stop',
  STOP_LOSS_LIMIT: 'stop_limit',
  TAKE_PROFIT_LIMIT: 'stop_limit',
};

const NATIVE_TYPE: Record<OrderType, string> = { market: 'MARKET', limit: 'LIMIT', stop: 'STOP_LOSS', stop_limit: 'STOP_LOSS_LIMIT' };

/** A price or quantity field, undefined when absent or zero (Binance sends `0.00000000` for "none"). */
function opt(v: unknown, field: string): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = num(v, field, ID);
  return n === 0 ? undefined : n;
}

function binanceSymbol(inst: Instrument): string {
  if (inst.native) return inst.native;
  if (inst.assetClass !== 'crypto') throw new NotSupportedError(`binance-testnet: only crypto pairs (got ${inst.symbol})`, { provider: ID });
  return `${inst.base}${inst.quote}`;
}

function fillsOf(row: Record<string, unknown>, inst: Instrument, time: number, orderId: string): Fill[] | undefined {
  if (!Array.isArray(row.fills)) return undefined;
  return row.fills.filter(isRecord).map((f) => ({
    provider: ID,
    instrument: inst,
    time,
    side: row.side === 'SELL' ? 'sell' : 'buy',
    price: num(f.price, 'fill price', ID),
    size: num(f.qty, 'fill qty', ID),
    fee: num(f.commission, 'commission', ID),
    ...(typeof f.commissionAsset === 'string' ? { feeAsset: f.commissionAsset } : {}),
    ...(f.tradeId !== undefined ? { id: String(f.tradeId) } : {}),
    orderId,
    liquidity: 'taker' as const,
  }));
}

function timeInForce(row: Record<string, unknown>, type: OrderType): TimeInForce | undefined {
  const tif = typeof row.timeInForce === 'string' ? row.timeInForce.toLowerCase() : '';
  return type !== 'market' && ['gtc', 'ioc', 'fok'].includes(tif) ? (tif as TimeInForce) : undefined;
}

function times(row: Record<string, unknown>): { created: number; updated: number | undefined } {
  return { created: num(row.time ?? row.transactTime ?? row.workingTime, 'time', ID), updated: opt(row.updateTime ?? row.transactTime, 'updateTime') };
}

/** Binance order object (order, query, cancel, FULL place response) to an Order. */
export function binanceOrder(row: unknown, known?: Instrument): Order {
  if (!isRecord(row) || typeof row.symbol !== 'string' || row.orderId === undefined) throw new ProviderError('binance-testnet: unexpected order payload', { provider: ID });
  const inst = known ?? parseVenueSymbol(row.symbol, { assetClass: 'crypto' });
  const filled = num(row.executedQty ?? 0, 'executedQty', ID);
  const quoteFilled = opt(row.cummulativeQuoteQty, 'cummulativeQuoteQty');
  const { created, updated } = times(row);
  const id = String(row.orderId);
  const type = TYPES[String(row.type)] ?? 'market';
  const limited = type === 'limit' || type === 'stop_limit';
  return compact({
    broker: ID,
    id,
    // A cancel answer carries the cancel's own id in clientOrderId and the order's in origClientOrderId.
    clientOrderId: String(row.origClientOrderId ?? row.clientOrderId ?? ''),
    instrument: inst,
    side: row.side === 'SELL' ? 'sell' : 'buy',
    type,
    status: STATUS[String(row.status)] ?? 'open',
    timeInForce: timeInForce(row, type),
    size: opt(row.origQty, 'origQty'),
    notional: opt(row.origQuoteOrderQty, 'origQuoteOrderQty'),
    filledSize: filled,
    avgFillPrice: filled > 0 && quoteFilled !== undefined ? quoteFilled / filled : undefined,
    limitPrice: limited ? opt(row.price, 'price') : undefined,
    stopPrice: opt(row.stopPrice, 'stopPrice'),
    createdAt: created,
    updatedAt: updated,
    fills: fillsOf(row, inst, updated ?? created, id),
  });
}

/** Query parameters of POST /api/v3/order for a normalized order. */
export function binanceOrderParams(order: NormalizedOrder): Record<string, string> {
  const resting = order.type === 'limit' || order.type === 'stop_limit';
  return {
    symbol: binanceSymbol(order.instrument),
    side: order.side.toUpperCase(),
    type: NATIVE_TYPE[order.type],
    newClientOrderId: order.clientOrderId,
    newOrderRespType: 'FULL',
    ...(resting ? { timeInForce: order.timeInForce.toUpperCase() } : {}),
    ...(order.size !== undefined ? { quantity: decimal(order.size) } : {}),
    ...(order.notional !== undefined ? { quoteOrderQty: decimal(order.notional) } : {}),
    ...(order.limitPrice !== undefined ? { price: decimal(order.limitPrice) } : {}),
    ...(order.stopPrice !== undefined ? { stopPrice: decimal(order.stopPrice) } : {}),
  };
}

function balancesOf(body: unknown): Balance[] {
  if (!isRecord(body) || !Array.isArray(body.balances)) throw new ProviderError('binance-testnet: unexpected account payload', { provider: ID });
  return body.balances
    .filter(isRecord)
    .map((b) => ({ asset: String(b.asset), free: num(b.free, 'free', ID), locked: num(b.locked, 'locked', ID) }))
    .filter((b) => b.free + b.locked > 0);
}

/** Balances valued in `valuation` at the best bid of `ASSETvaluation`; assets without such a pair are unpriced. */
export function valueBalances(balances: Balance[], bids: Map<string, number>, valuation: string): { equity: number; cash: number; unpriced: string[] } {
  let equity = 0;
  let cash = 0;
  const unpriced: string[] = [];
  for (const b of balances) {
    const total = b.free + b.locked;
    if (b.asset === valuation) {
      cash += total;
      equity += total;
      continue;
    }
    const bid = bids.get(`${b.asset}${valuation}`);
    if (bid) equity += total * bid;
    else unpriced.push(b.asset);
  }
  return { equity, cash, unpriced };
}

const DUPLICATE = -2010;
const NO_ORDER = -2013;
const isDuplicate = (error: unknown) => error instanceof ProviderError && Number(error.code) === DUPLICATE && /duplicate/i.test(error.message);
const isMissing = (error: unknown) => error instanceof ProviderError && (Number(error.code) === NO_ORDER || Number(error.code) === -2011);

/**
 * Binance Spot Test Network account (https://testnet.binance.vision): virtual funds, real matching engine.
 * Keys come from testnet.binance.vision (`BINANCE_TESTNET_API_KEY` / `BINANCE_TESTNET_API_SECRET`).
 * Spot has no positions: each balance other than the valuation asset is reported as one.
 */
export class BinanceTestnetBroker implements Broker {
  readonly id = ID;
  readonly environment = 'testnet' as const;
  readonly host: string;
  private readonly http: HttpClient;
  private readonly apiKey: string;
  private readonly secret: string;
  private readonly clock: Clock;
  private readonly options: BinanceTestnetOptions;
  private readonly valuation: string;
  private readonly base: string;

  constructor(options: BinanceTestnetOptions = {}) {
    const live = isLiveEngine(options);
    const [id, base, keyVar, secretVar, what] = live
      ? ['binance-live', LIVE, 'BINANCE_TRADE_API_KEY', 'BINANCE_TRADE_API_SECRET', 'a Binance key with spot trading enabled (not your read-only key)']
      : [ID, TESTNET, 'BINANCE_TESTNET_API_KEY', 'BINANCE_TESTNET_API_SECRET', 'a key made on testnet.binance.vision'];
    this.base = base;
    this.host = assertHost(id, options.baseUrl ?? base, live ? 'live' : 'sandbox');
    this.options = options;
    this.apiKey = credential(id, options.apiKey, keyVar, 'apiKey', what);
    this.secret = credential(id, options.apiSecret, secretVar, 'apiSecret', what);
    this.clock = options.clock ?? systemClock;
    this.valuation = (options.valuationAsset ?? 'USDT').toUpperCase();
    this.http = client(id, base, options, { capacity: 200, refillPerSecond: 40 }, (_s, body) => isRecord(body) && [-2014, -2015, -1022].includes(Number(body.code)));
  }

  private async signed<T = unknown>(method: HttpMethod, path: string, params: Record<string, string>, weight = 1, retries?: number): Promise<T> {
    const { data } = await this.http.send<T>(path, {
      method,
      weight,
      headers: { 'X-MBX-APIKEY': this.apiKey },
      ...(retries !== undefined ? { retries } : {}),
      ...(this.options.signal ? { signal: this.options.signal } : {}),
      sign: async (req) => {
        const query = new URLSearchParams({ ...params, recvWindow: String(this.options.recvWindow ?? 5000), timestamp: String(this.clock.now()) }).toString();
        return { ...req, url: `${req.url.split('?')[0]}?${query}&signature=${await binanceSignature(this.secret, query)}` };
      },
    });
    return data;
  }

  normalize(request: OrderRequest): NormalizedOrder {
    const order = normalizeRequest(request, (type) => (type === 'market' ? 'ioc' : 'gtc'));
    binanceSymbol(order.instrument);
    if (order.timeInForce === 'day') throw new NotSupportedError('binance-testnet: no day orders on Binance spot (use gtc, ioc or fok)', { provider: ID });
    return order;
  }

  async placeOrder(order: NormalizedOrder): Promise<Order> {
    return placeOnce(
      async () => binanceOrder(await this.signed('POST', '/api/v3/order', binanceOrderParams(order), 1, 0), order.instrument),
      () => this.getOrder({ clientOrderId: order.clientOrderId, instrument: order.instrument }),
      isDuplicate,
    );
  }

  async testOrder(order: NormalizedOrder): Promise<void> {
    await this.signed('POST', '/api/v3/order/test', binanceOrderParams(order), 1);
  }

  private ref(ref: { id?: string; clientOrderId?: string; instrument?: InstrumentLike }): { inst: Instrument; params: Record<string, string> } {
    if (!ref.instrument) throw new InvalidArgumentError('binance-testnet: pass the instrument with the order id');
    const inst = toInstrument(ref.instrument);
    const key: Record<string, string> | undefined = ref.id ? { orderId: ref.id } : ref.clientOrderId ? { origClientOrderId: ref.clientOrderId } : undefined;
    if (!key) throw new InvalidArgumentError('binance-testnet: pass id or clientOrderId');
    return { inst, params: { symbol: binanceSymbol(inst), ...key } };
  }

  async getOrder(ref: { id?: string; clientOrderId?: string; instrument?: InstrumentLike }): Promise<Order | undefined> {
    const { inst, params } = this.ref(ref);
    try {
      return binanceOrder(await this.signed('GET', '/api/v3/order', params, 4), inst);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  async listOrders(query: OrderQuery = {}): Promise<Order[]> {
    const status = query.status ?? 'open';
    const insts = (query.instruments ?? []).map((i) => toInstrument(i));
    const from = query.from !== undefined ? resolveTime(query.from, this.clock.now()) : 0;
    const out: Order[] = [];
    if (status === 'open') {
      if (insts.length === 0) out.push(...(await this.open()));
      for (const inst of insts) out.push(...(await this.open(inst)));
    } else {
      if (insts.length === 0) throw new InvalidArgumentError('binance-testnet: closed and all orders are read one pair at a time: pass instruments');
      for (const inst of insts) {
        const data = await this.signed<unknown>('GET', '/api/v3/allOrders', { symbol: binanceSymbol(inst), limit: String(Math.min(query.limit ?? 100, 1000)), ...(from ? { startTime: String(from) } : {}) }, 20);
        if (!Array.isArray(data)) throw new ProviderError('binance-testnet: unexpected orders payload', { provider: ID });
        out.push(...data.map((r) => binanceOrder(r, inst)).filter((o) => status === 'all' || !['pending', 'open', 'partially_filled'].includes(o.status)));
      }
    }
    return out.filter((o) => o.createdAt >= from).sort((a, b) => b.createdAt - a.createdAt).slice(0, query.limit ?? 100);
  }

  private async open(inst?: Instrument): Promise<Order[]> {
    const data = await this.signed<unknown>('GET', '/api/v3/openOrders', inst ? { symbol: binanceSymbol(inst) } : {}, inst ? 6 : 80);
    if (!Array.isArray(data)) throw new ProviderError('binance-testnet: unexpected orders payload', { provider: ID });
    return data.map((r) => binanceOrder(r, inst));
  }

  async cancelOrder(ref: { id?: string; clientOrderId?: string; instrument?: InstrumentLike }): Promise<Order | undefined> {
    const { inst, params } = this.ref(ref);
    try {
      return binanceOrder(await this.signed('DELETE', '/api/v3/order', params, 1), inst);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  async cancelAll(instruments?: InstrumentLike[]): Promise<number> {
    const symbols = new Set(instruments?.map((i) => binanceSymbol(toInstrument(i))) ?? (await this.open()).map((o) => binanceSymbol(o.instrument)));
    let n = 0;
    for (const symbol of symbols) {
      try {
        const data = await this.signed<unknown>('DELETE', '/api/v3/openOrders', { symbol }, 1);
        n += Array.isArray(data) ? data.length : 0;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return n;
  }

  private async balances(): Promise<{ balances: Balance[]; canTrade: boolean }> {
    const body = await this.signed<unknown>('GET', '/api/v3/account', { omitZeroBalances: 'true' }, 20);
    return { balances: balancesOf(body), canTrade: !isRecord(body) || body.canTrade !== false };
  }

  async getPositions(): Promise<Position[]> {
    const { balances } = await this.balances();
    // Testnet accounts can hold assets whose code is not a valid instrument (e.g. non-ASCII test tokens): skip them.
    return balances.flatMap((b) => {
      if (b.asset === this.valuation) return [];
      try {
        return [{ broker: ID, instrument: toInstrument(`${b.asset}/${this.valuation}`), size: b.free + b.locked }];
      } catch {
        return [];
      }
    });
  }

  async getAccount(): Promise<Account> {
    const { balances, canTrade } = await this.balances();
    const book = await this.http.get<unknown>('/api/v3/ticker/bookTicker', {}, { weight: 4 });
    const bids = new Map<string, number>();
    if (Array.isArray(book)) for (const t of book) if (isRecord(t) && typeof t.symbol === 'string') bids.set(t.symbol, Number(t.bidPrice));
    const { equity, cash, unpriced } = valueBalances(balances, bids, this.valuation);
    return { broker: ID, paper: true, currency: this.valuation, equity, cash, balances, ...(unpriced.length ? { unpriced } : {}), tradingBlocked: !canTrade };
  }

  async quote(input: InstrumentLike): Promise<BrokerQuote> {
    const body = await this.http.get<unknown>('/api/v3/ticker/bookTicker', { symbol: binanceSymbol(toInstrument(input)) }, { weight: 2 });
    if (!isRecord(body)) throw new ProviderError('binance-testnet: unexpected bookTicker payload', { provider: ID });
    return { bid: num(body.bidPrice, 'bidPrice', ID), ask: num(body.askPrice, 'askPrice', ID) };
  }

  async fills(query: FillQuery & { instruments?: InstrumentLike[] } = {}): Promise<Fill[]> {
    if (!query.instruments?.length) throw new InvalidArgumentError('binance-testnet: pass instruments: Binance returns trades one pair at a time');
    const fills = await binanceFills({ ...this.options, ...query, instruments: query.instruments, baseUrl: this.options.baseUrl ?? this.base, apiKey: this.apiKey, apiSecret: this.secret });
    return fills.map((f) => ({ ...f, provider: ID }));
  }
}
