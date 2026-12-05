import { InvalidArgumentError, NotSupportedError, ProviderError } from '../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { Instrument } from '../core/types.js';
import { isoMs, isRecord, num } from '../core/util.js';
import type { Fill, FillQuery } from '../history/fill.js';
import { resolveTime } from '../series/time.js';
import { assertHost, compact, decimal, isLiveEngine, normalizeRequest, placeOnce } from '../trade/common.js';
import type { Account, Broker, BrokerQuote, NormalizedOrder, Order, OrderQuery, OrderRequest, OrderStatus, OrderType, Position, TimeInForce } from '../trade/types.js';
import { OANDA_HOSTS, OandaClient, oandaSymbol, type OandaClientOptions } from './client.js';
import { oandaFills, oandaInstrumentOf } from './history.js';
import { OandaProvider } from './provider.js';

const ID = 'oanda-practice';
const LIVE_ID = 'oanda-live';

export type OandaBrokerOptions = Omit<OandaClientOptions, 'environment'>;

/** Order types the trader's agent places; take-profit, stop-loss and trailing stops hang on trades and are left alone. */
const ENTRY_TYPES = new Set(['MARKET', 'LIMIT', 'STOP', 'MARKET_IF_TOUCHED']);

const TYPE: Record<string, OrderType> = { MARKET: 'market', LIMIT: 'limit', STOP: 'stop', MARKET_IF_TOUCHED: 'limit' };
const TIF_OUT: Record<TimeInForce, string> = { day: 'GFD', gtc: 'GTC', ioc: 'IOC', fok: 'FOK' };
const TIF_IN: Record<string, TimeInForce> = { GFD: 'day', GTC: 'gtc', GTD: 'gtc', IOC: 'ioc', FOK: 'fok' };
const STATE: Record<string, OrderStatus> = { PENDING: 'open', TRIGGERED: 'pending', FILLED: 'filled', CANCELLED: 'canceled' };

const optNum = (v: unknown): number | undefined => (v === undefined || v === null || v === '' ? undefined : Number.isFinite(Number(v)) ? Number(v) : undefined);

/** Filled size, average price and status of an order, from its ORDER_FILL transaction when known. */
function execution(row: Record<string, unknown>, units: number, fill: unknown): { filled: number; avg: number | undefined; status: OrderStatus } {
  const state = String(row.state);
  const known = isRecord(fill);
  const filled = known ? Math.abs(Number(fill.units) || 0) : state === 'FILLED' ? Math.abs(units) : 0;
  const status = STATE[state] ?? 'open';
  return {
    filled,
    avg: known ? optNum(fill.fullVWAP ?? fill.price) : undefined,
    status: status === 'filled' && filled > 0 && filled < Math.abs(units) ? 'partially_filled' : status,
  };
}

const closedAt = (row: Record<string, unknown>): number | undefined => {
  const t = row.filledTime ?? row.cancelledTime;
  return typeof t === 'string' ? Date.parse(t) : undefined;
};

/** A v20 order object (`GET /v3/accounts/{id}/orders/{specifier}`) to an Order; `fill` is its ORDER_FILL transaction when known. */
export function oandaOrder(row: unknown, fill?: unknown, broker = ID): Order {
  if (!isRecord(row) || row.id === undefined || typeof row.instrument !== 'string') throw new ProviderError(`${broker}: unexpected order payload`, { provider: broker });
  const units = num(row.units, 'units', broker);
  const type = TYPE[String(row.type)] ?? 'market';
  const price = optNum(row.price);
  const ext = isRecord(row.clientExtensions) ? row.clientExtensions : {};
  const { filled, avg, status } = execution(row, units, fill);
  return compact({
    broker,
    id: String(row.id),
    clientOrderId: typeof ext.id === 'string' ? ext.id : '',
    instrument: oandaInstrumentOf(row.instrument),
    side: units < 0 ? 'sell' : 'buy',
    type,
    status,
    timeInForce: TIF_IN[String(row.timeInForce)],
    size: Math.abs(units),
    filledSize: filled,
    avgFillPrice: avg,
    limitPrice: type === 'limit' ? price : undefined,
    stopPrice: type === 'stop' ? price : undefined,
    createdAt: isoMs(row.createTime, 'createTime', broker),
    updatedAt: closedAt(row),
  });
}

/** The transaction `key` of an order answer, when it belongs to order `id`. */
function linked(body: Record<string, unknown>, key: string, id: string): Record<string, unknown> | undefined {
  const tx = body[key];
  return isRecord(tx) && String(tx.orderID) === id ? tx : undefined;
}

function placedStatus(fill: Record<string, unknown> | undefined, cancel: Record<string, unknown> | undefined, filled: number, size: number): OrderStatus {
  if (fill) return cancel || filled < size ? 'partially_filled' : 'filled';
  return cancel ? 'canceled' : 'open';
}

/** The answer to `POST /orders` (create, then fill or cancel transactions) to an Order. */
export function oandaPlaced(body: unknown, order: NormalizedOrder, broker = ID): Order {
  const create = isRecord(body) && isRecord(body.orderCreateTransaction) ? body.orderCreateTransaction : undefined;
  if (!isRecord(body) || !create || create.id === undefined) throw new ProviderError(`${broker}: unexpected order answer`, { provider: broker });
  const id = String(create.id);
  const fill = linked(body, 'orderFillTransaction', id);
  const cancel = linked(body, 'orderCancelTransaction', id);
  const filled = fill ? Math.abs(Number(fill.units) || 0) : 0;
  const size = Math.abs(Number(create.units) || order.size || 0);
  return compact({
    broker,
    id,
    clientOrderId: order.clientOrderId,
    instrument: order.instrument,
    side: order.side,
    type: order.type,
    status: placedStatus(fill, cancel, filled, size),
    timeInForce: order.timeInForce,
    size,
    filledSize: filled,
    avgFillPrice: fill ? optNum(fill.fullVWAP ?? fill.price) : undefined,
    limitPrice: order.limitPrice,
    stopPrice: order.stopPrice,
    createdAt: typeof create.time === 'string' ? Date.parse(create.time) : Date.now(),
  });
}

/** Request body of `POST /v3/accounts/{id}/orders`: units are signed (negative to sell). */
export function oandaOrderBody(order: NormalizedOrder): { order: Record<string, unknown> } {
  const units = `${order.side === 'sell' ? '-' : ''}${decimal(order.size!)}`;
  const type = { market: 'MARKET', limit: 'LIMIT', stop: 'STOP', stop_limit: 'STOP' }[order.type];
  const price = order.type === 'stop' ? order.stopPrice : order.limitPrice;
  return {
    order: {
      type,
      instrument: oandaSymbol(order.instrument),
      units,
      timeInForce: TIF_OUT[order.timeInForce],
      positionFill: 'DEFAULT',
      ...(price !== undefined ? { price: decimal(price) } : {}),
      clientExtensions: { id: order.clientOrderId, tag: 'tickwire' },
    },
  };
}

/** Open positions: one per side held, signed (a hedging account can hold both sides of an instrument). */
export function oandaPositions(body: unknown, broker = ID): Position[] {
  if (!isRecord(body) || !Array.isArray(body.positions)) throw new ProviderError(`${broker}: unexpected positions payload`, { provider: broker });
  const out: Position[] = [];
  for (const p of body.positions) {
    if (!isRecord(p) || typeof p.instrument !== 'string') continue;
    for (const side of [p.long, p.short]) {
      if (!isRecord(side)) continue;
      const units = Number(side.units);
      if (!Number.isFinite(units) || units === 0) continue;
      out.push(
        compact({
          broker,
          instrument: oandaInstrumentOf(p.instrument),
          size: units,
          avgPrice: optNum(side.averagePrice),
          unrealizedPnl: optNum(side.unrealizedPL),
        }),
      );
    }
  }
  return out;
}

/** Account summary to an Account: equity is OANDA's NAV, cash the balance, buying power the margin available. */
export function oandaAccount(body: unknown, broker = ID, paper = true): Account {
  const a = isRecord(body) && isRecord(body.account) ? body.account : undefined;
  if (!a) throw new ProviderError(`${broker}: unexpected account payload`, { provider: broker });
  const margin = optNum(a.marginAvailable);
  return {
    broker,
    paper,
    currency: typeof a.currency === 'string' ? a.currency : 'USD',
    equity: num(a.NAV, 'NAV', broker),
    cash: num(a.balance, 'balance', broker),
    ...(margin !== undefined ? { buyingPower: margin } : {}),
  };
}

const isDuplicate = (e: unknown) => e instanceof ProviderError && /CLIENT_ORDER_ID_ALREADY_EXISTS|client.?order.?id.*(exists|already)/i.test(`${e.code ?? ''} ${e.message}`);

/**
 * An OANDA **fxTrade Practice** account (https://api-fxpractice.oanda.com, play money), with a practice personal
 * access token in `OANDA_PRACTICE_TOKEN`. Before every call that touches the account, tickwire checks it talks to the
 * practice host (OANDA tells practice from live by host only) and refuses otherwise. Forex pairs and metals (`EUR/USD`,
 * `XAU/USD`), sizes in units of the base (`XAU`: ounces). Place orders through `guard()`.
 */
export class OandaPracticeBroker implements Broker {
  readonly id: string;
  readonly environment: 'paper' | 'live';
  readonly host: string;
  readonly client: OandaClient;
  private readonly data: OandaProvider;
  private readonly live: boolean;

  constructor(options: OandaBrokerOptions = {}) {
    this.live = isLiveEngine(options);
    this.id = this.live ? LIVE_ID : ID;
    this.environment = this.live ? 'live' : 'paper';
    const environment = this.live ? 'live' : 'practice';
    this.host = assertHost(this.id, options.baseUrl ?? OANDA_HOSTS[environment], this.live ? 'live' : 'sandbox');
    this.client = new OandaClient(this.id, { ...options, environment });
    this.data = new OandaProvider({ client: this.client });
  }

  /** The account, after checking it is a practice account (any account of the live token for `oanda-live`). */
  async account(): Promise<string> {
    return this.live ? this.client.accountId() : this.client.practiceAccount(this.id);
  }

  normalize(request: OrderRequest): NormalizedOrder {
    const order = normalizeRequest(request, (type) => (type === 'market' ? 'fok' : 'gtc'));
    const inst = order.instrument;
    if (inst.assetClass === 'future') throw new NotSupportedError(`${this.id}: futures are not traded on OANDA (pairs like EUR/USD, XAU/USD)`, { provider: this.id });
    if (order.notional !== undefined) throw new NotSupportedError(`${this.id}: give a size in units of ${inst.base}, not a notional`, { provider: this.id });
    if (order.type === 'stop_limit') throw new NotSupportedError(`${this.id}: no stop-limit orders on OANDA (use stop or limit)`, { provider: this.id });
    if (order.type === 'market' && order.timeInForce !== 'fok' && order.timeInForce !== 'ioc') throw new NotSupportedError(`${this.id}: market orders are fok or ioc`, { provider: this.id });
    // Pairs are forex here, whatever the symbol's default class: shorting a pair is ordinary.
    const forex: Instrument = toInstrument(inst.symbol, { assetClass: 'forex', ...(inst.native !== undefined ? { native: inst.native } : {}) });
    return { ...order, instrument: forex };
  }

  private async checkUnits(order: NormalizedOrder): Promise<void> {
    const info = await this.data.instrumentInfo(order.instrument);
    const size = order.size!;
    const step = 10 ** -info.tradeUnitsPrecision;
    if (Math.abs(Math.round(size / step) * step - size) > step * 1e-6) {
      throw new InvalidArgumentError(`${this.id}: ${info.name} takes sizes in steps of ${step} units (got ${size})`);
    }
    if (size > info.maximumOrderUnits) throw new InvalidArgumentError(`${this.id}: ${size} units is over OANDA's maximum of ${info.maximumOrderUnits} for ${info.name}`);
  }

  async placeOrder(order: NormalizedOrder): Promise<Order> {
    const account = await this.account();
    await this.checkUnits(order);
    return placeOnce(
      async () => oandaPlaced(await this.client.call('POST', `/v3/accounts/${account}/orders`, { body: oandaOrderBody(order), retries: 0 }), order, this.id),
      () => this.getOrder({ clientOrderId: order.clientOrderId }),
      isDuplicate,
    );
  }

  private async fillOf(account: string, row: Record<string, unknown>): Promise<unknown> {
    if (row.fillingTransactionID === undefined) return undefined;
    const body = await this.client.call<unknown>('GET', `/v3/accounts/${account}/transactions/${encodeURIComponent(String(row.fillingTransactionID))}`).catch(() => undefined);
    return isRecord(body) ? body.transaction : undefined;
  }

  async getOrder(ref: { id?: string; clientOrderId?: string }): Promise<Order | undefined> {
    const spec = ref.id ?? (ref.clientOrderId ? `@${ref.clientOrderId}` : undefined);
    if (!spec) throw new InvalidArgumentError(`${this.id}: getOrder needs id or clientOrderId`);
    const account = await this.account();
    try {
      const body = await this.client.call<unknown>('GET', `/v3/accounts/${account}/orders/${encodeURIComponent(spec)}`);
      const row = isRecord(body) ? body.order : undefined;
      if (!isRecord(row)) return undefined;
      return oandaOrder(row, await this.fillOf(account, row), this.id);
    } catch (error) {
      if (error instanceof ProviderError && error.status === 404) return undefined;
      throw error;
    }
  }

  async listOrders(query: OrderQuery = {}): Promise<Order[]> {
    const account = await this.account();
    const status = query.status ?? 'open';
    const names = query.instruments?.map((i) => oandaSymbol(toInstrument(i)));
    const from = query.from !== undefined ? resolveTime(query.from, Date.now()) : undefined;
    const body =
      status === 'open'
        ? await this.client.call<unknown>('GET', `/v3/accounts/${account}/pendingOrders`)
        : await this.client.call<unknown>('GET', `/v3/accounts/${account}/orders`, {
            query: { state: 'ALL', count: Math.min(query.limit ?? 100, 500), ...(names?.length === 1 ? { instrument: names[0] } : {}) },
          });
    if (!isRecord(body) || !Array.isArray(body.orders)) throw new ProviderError(`${this.id}: unexpected orders payload`, { provider: this.id });
    const rows = body.orders.filter((o): o is Record<string, unknown> => isRecord(o) && ENTRY_TYPES.has(String(o.type)) && typeof o.instrument === 'string');
    const orders = rows
      .filter((o) => !names || names.includes(String(o.instrument)))
      .map((o) => oandaOrder(o, undefined, this.id))
      .filter((o) => (status === 'closed' ? o.status !== 'open' && o.status !== 'pending' : true))
      .filter((o) => from === undefined || o.createdAt >= from);
    return orders.slice(0, query.limit ?? 100);
  }

  async cancelOrder(ref: { id?: string; clientOrderId?: string }): Promise<Order | undefined> {
    const spec = ref.id ?? (ref.clientOrderId ? `@${ref.clientOrderId}` : undefined);
    if (!spec) throw new InvalidArgumentError(`${this.id}: cancelOrder needs id or clientOrderId`);
    const account = await this.account();
    try {
      await this.client.call('PUT', `/v3/accounts/${account}/orders/${encodeURIComponent(spec)}/cancel`, { retries: 0 });
    } catch (error) {
      if (error instanceof ProviderError && error.status === 404) return this.getOrder(ref);
      throw error;
    }
    return this.getOrder(ref);
  }

  /** Cancel every pending entry order (market, limit, stop, if-touched). Stop-losses and take-profits attached to open trades stay. */
  async cancelAll(instruments?: InstrumentLike[]): Promise<number> {
    const open = await this.listOrders({ status: 'open', ...(instruments ? { instruments } : {}), limit: 500 });
    let n = 0;
    for (const o of open) if (await this.cancelOrder({ id: o.id }).catch(() => undefined)) n++;
    return n;
  }

  async getPositions(): Promise<Position[]> {
    const account = await this.account();
    return oandaPositions(await this.client.call('GET', `/v3/accounts/${account}/openPositions`), this.id);
  }

  async getAccount(): Promise<Account> {
    const account = await this.account();
    return oandaAccount(await this.client.call('GET', `/v3/accounts/${account}/summary`), this.id, !this.live);
  }

  async quote(input: InstrumentLike): Promise<BrokerQuote> {
    await this.account();
    const q = await this.data.getQuote(input);
    return { bid: q.bid, ask: q.ask };
  }

  async fills(query: FillQuery & { instruments?: InstrumentLike[] } = {}): Promise<Fill[]> {
    await this.account();
    const names = query.instruments?.map((i) => toInstrument(i).symbol);
    const fills = await oandaFills({ ...query, client: this.client });
    return fills.map((f) => ({ ...f, provider: this.id })).filter((f) => !names || names.includes(f.instrument.symbol));
  }
}
