import { InvalidArgumentError, NotSupportedError, OrderRefusedError, ProviderError } from '../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { Instrument } from '../core/types.js';
import { isRecord } from '../core/util.js';
import type { Fill, FillQuery } from '../history/fill.js';
import { resolveTime } from '../series/time.js';
import { compact, decimal, isLiveEngine, normalizeRequest, placeOnce } from '../trade/common.js';
import type { Account, Broker, BrokerQuote, NormalizedOrder, Order, OrderQuery, OrderRequest, OrderStatus, OrderType, Position, TimeInForce } from '../trade/types.js';
import { ibkrDate, IbkrGateway, type IbkrGatewayOptions } from './gateway.js';
import { IbkrProvider, snapshotNumber } from './provider.js';

const ID = 'ibkr-paper';
const SLOW = 5_200;

export interface IbkrPaperOptions extends IbkrGatewayOptions {
  /** A gateway shared with an `IbkrProvider`. */
  gateway?: IbkrGateway;
  /**
   * IBKR sometimes asks to confirm an order (price far from the market, size…). Return false to cancel it.
   * Default: confirm (the guard and the trader already approved the order). The messages go to the journal either way.
   */
  onReply?: (messages: string[]) => boolean | Promise<boolean>;
  /** `extOperator` sent with futures cancels (CME rule 536-B), default `tickwire`. */
  operator?: string;
}

const STATUS: Record<string, OrderStatus> = {
  pendingsubmit: 'pending',
  presubmitted: 'pending',
  apipending: 'pending',
  submitted: 'open',
  pendingcancel: 'open',
  filled: 'filled',
  cancelled: 'canceled',
  apicancelled: 'canceled',
  inactive: 'rejected',
};

const n = (v: unknown): number | undefined => snapshotNumber(v);
const str = (...values: unknown[]): string | undefined => values.find((v): v is string => typeof v === 'string' && v !== '');

export function ibkrOrderType(value: unknown): OrderType {
  const t = String(value ?? '').toUpperCase();
  if (/STOP\s*LIMIT|STP\s*LMT/.test(t)) return 'stop_limit';
  if (/^(LMT|LIMIT)/.test(t)) return 'limit';
  if (/^(STP|STOP)/.test(t)) return 'stop';
  return 'market';
}

function ibkrTif(value: unknown): TimeInForce | undefined {
  const t = String(value ?? '').toLowerCase();
  return t === 'day' || t === 'gtc' || t === 'ioc' ? t : undefined;
}

function status(raw: unknown, filled: number, total: number | undefined): OrderStatus {
  const s = STATUS[String(raw ?? '').toLowerCase()] ?? 'open';
  return s === 'open' && filled > 0 && (total === undefined || filled < total) ? 'partially_filled' : s;
}

/** The first field present: live order rows use camelCase, the order status endpoint snake_case. */
const field = (row: Record<string, unknown>, ...keys: string[]): unknown => keys.map((k) => row[k]).find((v) => v !== undefined && v !== null);

/** STP keeps its trigger in `price`; STP LMT has the limit in `price` and the trigger in `auxPrice`. */
function orderPrices(type: OrderType, price: number | undefined, aux: number | undefined): { limitPrice?: number | undefined; stopPrice?: number | undefined } {
  if (type === 'limit') return { limitPrice: price };
  if (type === 'stop') return { stopPrice: price };
  if (type === 'stop_limit') return { limitPrice: price, stopPrice: aux };
  return {};
}

/** An order row (`/iserver/account/orders` or `/iserver/account/order/status/{id}`) to an Order. */
export function ibkrOrder(row: Record<string, unknown>, inst: Instrument): Order {
  const id = str(String(field(row, 'orderId', 'order_id') ?? ''));
  if (!id) throw new ProviderError('ibkr-paper: unexpected order payload', { provider: ID });
  const filledSize = n(field(row, 'filledQuantity', 'cum_fill')) ?? 0;
  const size = n(field(row, 'totalSize', 'total_size', 'size'));
  const type = ibkrOrderType(field(row, 'origOrderType', 'orderType', 'order_type'));
  const avg = n(field(row, 'avgPrice', 'average_price'));
  const time = n(field(row, 'lastExecutionTime_r', 'order_time_r'));
  return compact({
    broker: ID,
    id,
    clientOrderId: str(row.order_ref, row.cOID) ?? '',
    instrument: inst,
    side: /^S/i.test(String(row.side ?? '')) ? 'sell' : 'buy',
    type,
    status: status(field(row, 'status', 'order_status'), filledSize, size),
    timeInForce: ibkrTif(field(row, 'timeInForce', 'tif')),
    size,
    filledSize,
    avgFillPrice: avg && avg > 0 ? avg : undefined,
    ...orderPrices(type, n(field(row, 'price', 'limit_price')), n(field(row, 'auxPrice', 'stop_price'))),
    createdAt: time ?? Date.now(),
  });
}

/** Request body item of POST /iserver/account/{accountId}/orders. */
export function ibkrOrderBody(order: NormalizedOrder, accountId: string, conid: number, future: boolean): Record<string, unknown> {
  const orderType = { market: 'MKT', limit: 'LMT', stop: 'STP', stop_limit: 'STP LMT' }[order.type];
  const price = order.type === 'stop' ? order.stopPrice : order.limitPrice;
  return {
    acctId: accountId,
    conid,
    orderType,
    side: order.side === 'buy' ? 'BUY' : 'SELL',
    quantity: Number(decimal(order.size!)),
    tif: order.timeInForce.toUpperCase(),
    cOID: order.clientOrderId,
    ...(price !== undefined ? { price } : {}),
    ...(order.type === 'stop_limit' ? { auxPrice: order.stopPrice } : {}),
    // Orders placed by a program, not keyed in by a person (CME rule 536-B).
    ...(future ? { manualIndicator: false } : {}),
  };
}

const isDuplicate = (e: unknown) => e instanceof ProviderError && /duplicate|already (been )?(used|exists)/i.test(e.message);

/**
 * An Interactive Brokers **paper** account, through the user's own Client Portal Gateway logged in with the paper
 * username. Before every call that touches the account, tickwire checks that IBKR reports a paper account and
 * refuses otherwise. Stocks by ticker, futures with their expiry month (`ES@2026-12`). Place orders through `guard()`.
 */
export class IbkrPaperBroker implements Broker {
  readonly id = ID;
  readonly environment = 'paper' as const;
  readonly host: string;
  readonly gateway: IbkrGateway;
  private readonly data: IbkrProvider;
  private readonly options: IbkrPaperOptions;
  private portfolioReady: Promise<unknown> | undefined;

  constructor(options: IbkrPaperOptions = {}) {
    this.options = options;
    this.gateway = options.gateway ?? new IbkrGateway(options);
    this.host = new URL(this.gateway.baseUrl).hostname;
    this.data = new IbkrProvider({ gateway: this.gateway });
  }

  /** The account, once IBKR has said it is a paper account (any account for `ibkr-live`). Throws OrderRefusedError (`live`) otherwise. */
  async paperAccount(): Promise<string> {
    const accounts = await this.gateway.ready();
    const id = await this.gateway.account();
    const paper = accounts.isPaper ?? /^DU/.test(id);
    if (!paper && !isLiveEngine(this.options)) {
      throw new OrderRefusedError(`ibkr-paper: account ${id} is not a paper account. Log the gateway in with your paper trading username; tickwire never trades a live IBKR account.`, { provider: ID, reason: 'live' });
    }
    return id;
  }

  normalize(request: OrderRequest): NormalizedOrder {
    const order = normalizeRequest(request, () => 'day');
    const inst = order.instrument;
    if (inst.assetClass === 'crypto') throw new NotSupportedError('ibkr-paper: crypto is not supported (stocks, futures, or a conid as native)', { provider: ID });
    if (inst.assetClass === 'future' && !inst.expiry && inst.native === undefined) {
      throw new InvalidArgumentError(`ibkr-paper: give the contract of ${inst.symbol} (e.g. ${inst.symbol}@2026-12; tickwire ibkr futures ${inst.base} lists them)`);
    }
    if (order.notional !== undefined) throw new NotSupportedError('ibkr-paper: give a size (shares or contracts), not a notional', { provider: ID });
    if (order.timeInForce === 'fok') throw new NotSupportedError('ibkr-paper: time in force is day, gtc or ioc', { provider: ID });
    return order;
  }

  async contractMultiplier(input: InstrumentLike): Promise<number> {
    return (await this.gateway.contract(input)).multiplier;
  }

  async placeOrder(order: NormalizedOrder): Promise<Order> {
    const account = await this.paperAccount();
    const contract = await this.gateway.contract(order.instrument);
    const body = { orders: [ibkrOrderBody(order, account, contract.conid, contract.secType === 'FUT')] };
    return placeOnce(
      async () => {
        const id = await this.submit(account, body);
        return (await this.getOrder({ id }).catch(() => undefined)) ?? this.placed(id, order);
      },
      () => this.getOrder({ clientOrderId: order.clientOrderId }),
      isDuplicate,
    );
  }

  /** Send the order and answer IBKR's confirmation prompts at once (any other request in between cancels it). */
  private async submit(account: string, body: unknown): Promise<string> {
    let answer = await this.gateway.call<unknown>('POST', `/iserver/account/${account}/orders`, { body, retries: 0 });
    for (let i = 0; i < 6; i++) {
      const row = Array.isArray(answer) ? answer.find(isRecord) : isRecord(answer) ? answer : undefined;
      if (!row) break;
      if (row.order_id !== undefined) return String(row.order_id);
      if (typeof row.id !== 'string') break;
      const messages = Array.isArray(row.message) ? row.message.map(String) : [String(row.message ?? '')];
      if (!(await (this.options.onReply ?? (() => true))(messages))) {
        await this.gateway.call('POST', `/iserver/reply/${row.id}`, { body: { confirmed: false }, retries: 0 }).catch(() => undefined);
        throw new OrderRefusedError(`ibkr-paper: order not confirmed (${messages.join(' ')})`, { provider: ID, reason: 'not_confirmed' });
      }
      answer = await this.gateway.call<unknown>('POST', `/iserver/reply/${row.id}`, { body: { confirmed: true }, retries: 0 });
    }
    throw new ProviderError(`ibkr-paper: unexpected order answer ${JSON.stringify(answer)?.slice(0, 200)}`, { provider: ID });
  }

  private placed(id: string, order: NormalizedOrder): Order {
    return compact({
      broker: ID,
      id,
      clientOrderId: order.clientOrderId,
      instrument: order.instrument,
      side: order.side,
      type: order.type,
      status: 'pending' as const,
      timeInForce: order.timeInForce,
      size: order.size,
      filledSize: 0,
      limitPrice: order.limitPrice,
      stopPrice: order.stopPrice,
      createdAt: Date.now(),
    });
  }

  private async instrumentOf(row: Record<string, unknown>): Promise<Instrument> {
    const conid = Number(row.conid);
    return this.gateway.instrumentOf(conid, {
      symbol: str(row.ticker, row.symbol, typeof row.contractDesc === 'string' ? row.contractDesc.split(' ')[0] : undefined),
      secType: str(row.secType, row.sec_type, row.assetClass),
      expiry: ibkrDate(row.expiry),
    });
  }

  private async rows(): Promise<Record<string, unknown>[]> {
    await this.paperAccount();
    const read = async () => this.gateway.call<unknown>('GET', '/iserver/account/orders', { slow: { key: 'orders', everyMs: SLOW } });
    let body = await read();
    // The first call after a login only starts the feed ("pre-flight").
    if (isRecord(body) && body.snapshot === false) body = await read();
    return isRecord(body) && Array.isArray(body.orders) ? body.orders.filter(isRecord) : [];
  }

  async getOrder(ref: { id?: string; clientOrderId?: string }): Promise<Order | undefined> {
    if (ref.id) {
      await this.paperAccount();
      try {
        const row = await this.gateway.call<unknown>('GET', `/iserver/account/order/status/${encodeURIComponent(ref.id)}`);
        if (isRecord(row) && (row.order_id !== undefined || row.orderId !== undefined)) return ibkrOrder(row, await this.instrumentOf(row));
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
      }
    }
    const found = (await this.rows()).find((r) => (ref.id ? String(r.orderId) === ref.id : r.order_ref === ref.clientOrderId));
    return found ? ibkrOrder(found, await this.instrumentOf(found)) : undefined;
  }

  async listOrders(query: OrderQuery = {}): Promise<Order[]> {
    const keep = orderFilter(query);
    const out: Order[] = [];
    for (const row of await this.rows()) {
      const o = ibkrOrder(row, await this.instrumentOf(row));
      if (keep(o)) out.push(o);
    }
    return out.slice(0, query.limit ?? 100);
  }

  async cancelOrder(ref: { id?: string; clientOrderId?: string }): Promise<Order | undefined> {
    const account = await this.paperAccount();
    const order = await this.getOrder(ref);
    if (!order) return undefined;
    const future = order.instrument.assetClass === 'future';
    await this.gateway.call('DELETE', `/iserver/account/${account}/order/${encodeURIComponent(order.id)}`, {
      ...(future ? { query: { manualIndicator: false, extOperator: this.options.operator ?? 'tickwire' } } : {}),
    });
    return (await this.getOrder({ id: order.id }).catch(() => undefined)) ?? order;
  }

  async cancelAll(): Promise<number> {
    let count = 0;
    for (const o of await this.listOrders({ status: 'open', limit: 1000 })) {
      await this.cancelOrder({ id: o.id });
      count++;
    }
    return count;
  }

  private async portfolio(): Promise<string> {
    const account = await this.paperAccount();
    // "/portfolio/accounts must be called prior to calling other /portfolio endpoints" (once per session).
    this.portfolioReady ??= this.gateway.call('GET', '/portfolio/accounts', { slow: { key: 'portfolio-accounts', everyMs: SLOW } }).catch((e: unknown) => {
      this.portfolioReady = undefined;
      throw e;
    });
    await this.portfolioReady;
    return account;
  }

  async getPositions(): Promise<Position[]> {
    const account = await this.portfolio();
    const out: Position[] = [];
    for (let page = 0; page < 50; page++) {
      const rows = await this.gateway.call<unknown>('GET', `/portfolio/${account}/positions/${page}`);
      const list = Array.isArray(rows) ? rows.filter(isRecord) : [];
      for (const r of list) {
        const size = n(r.position) ?? 0;
        if (size === 0) continue;
        out.push(ibkrPosition(r, await this.instrumentOf(r)));
      }
      if (list.length < 100) break;
    }
    return out;
  }

  async getAccount(): Promise<Account> {
    const account = await this.portfolio();
    return ibkrAccount(await this.gateway.call<unknown>('GET', `/portfolio/${account}/summary`));
  }

  async quote(input: InstrumentLike): Promise<BrokerQuote> {
    const q = await this.data.getQuote(input);
    return { bid: q.bid, ask: q.ask };
  }

  async fills(query: FillQuery & { instruments?: InstrumentLike[] } = {}): Promise<Fill[]> {
    await this.paperAccount();
    const now = Date.now();
    const from = query.from !== undefined ? resolveTime(query.from, now) : now - 7 * 86_400_000;
    const to = query.to !== undefined ? resolveTime(query.to, now) : now;
    const days = Math.min(7, Math.max(1, Math.ceil((now - from) / 86_400_000)));
    const rows = await this.gateway.call<unknown>('GET', '/iserver/account/trades', { query: { days }, slow: { key: 'trades', everyMs: SLOW } });
    const symbols = query.instruments?.map((i) => toInstrument(i).symbol);
    const out: Fill[] = [];
    for (const r of Array.isArray(rows) ? rows.filter(isRecord) : []) {
      const fill = ibkrFill(r, await this.instrumentOf(r));
      if (!fill || fill.time < from || fill.time > to || (symbols && !symbols.includes(fill.instrument.symbol))) continue;
      out.push(fill);
    }
    return out.sort((a, b) => a.time - b.time);
  }
}

function orderFilter(query: OrderQuery): (o: Order) => boolean {
  const wanted = query.status ?? 'open';
  const symbols = query.instruments?.map((i) => toInstrument(i).symbol);
  const from = query.from !== undefined ? resolveTime(query.from, Date.now()) : undefined;
  return (o) => {
    const open = o.status === 'pending' || o.status === 'open' || o.status === 'partially_filled';
    if (wanted !== 'all' && open !== (wanted === 'open')) return false;
    return (!symbols || symbols.includes(o.instrument.symbol)) && (from === undefined || o.createdAt >= from);
  };
}

/** A `/portfolio/{accountId}/positions/{page}` row to a Position (size in shares or contracts, negative when short). */
export function ibkrPosition(r: Record<string, unknown>, inst: Instrument): Position {
  const mv = n(r.mktValue);
  const pnl = n(r.unrealizedPnl);
  const avg = n(r.avgPrice);
  return {
    broker: ID,
    instrument: inst,
    size: n(r.position) ?? 0,
    ...(avg !== undefined ? { avgPrice: avg } : {}),
    ...(mv !== undefined ? { marketValue: mv } : {}),
    ...(pnl !== undefined ? { unrealizedPnl: pnl } : {}),
  };
}

/** `/portfolio/{accountId}/summary` to an Account. */
export function ibkrAccount(body: unknown): Account {
  if (!isRecord(body)) throw new ProviderError('ibkr-paper: unexpected account summary', { provider: ID });
  const value = (key: string) => {
    const v = body[key];
    return isRecord(v) ? { amount: n(v.amount), currency: str(v.currency) } : { amount: undefined, currency: undefined };
  };
  const liq = value('netliquidation');
  if (liq.amount === undefined) throw new ProviderError('ibkr-paper: no net liquidation value in the account summary', { provider: ID });
  const cash = value('totalcashvalue').amount;
  const bp = value('buyingpower').amount;
  return {
    broker: ID,
    paper: true,
    currency: liq.currency ?? 'USD',
    equity: liq.amount,
    cash: cash ?? 0,
    ...(bp !== undefined ? { buyingPower: bp } : {}),
  };
}

/** A `/iserver/account/trades` row to a Fill. */
export function ibkrFill(r: Record<string, unknown>, inst: Instrument): Fill | undefined {
  const time = n(r.trade_time_r);
  const price = n(r.price);
  const size = n(r.size);
  if (time === undefined || price === undefined || size === undefined) return undefined;
  const fee = n(r.commission);
  const orderId = str(r.order_id === undefined ? undefined : String(r.order_id));
  return {
    provider: ID,
    instrument: inst,
    time,
    side: /^S/i.test(String(r.side ?? '')) ? 'sell' : 'buy',
    price,
    size: Math.abs(size),
    fee: fee ?? 0,
    feeAsset: inst.quote,
    ...(typeof r.execution_id === 'string' ? { id: r.execution_id } : {}),
    ...(orderId ? { orderId } : {}),
  };
}
