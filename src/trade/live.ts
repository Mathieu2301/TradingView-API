import type { InstrumentLike } from '../core/instrument.js';
import type { Fill, FillQuery } from '../history/fill.js';
import { IbkrPaperBroker, type IbkrPaperOptions } from '../ibkr/broker.js';
import { OandaPracticeBroker, type OandaBrokerOptions } from '../oanda/broker.js';
import { AlpacaPaperBroker, type AlpacaPaperOptions } from './alpaca.js';
import { BinanceTestnetBroker, type BinanceTestnetOptions } from './binance.js';
import { LIVE_ENGINE } from './common.js';
import type { Account, Broker, BrokerQuote, NormalizedOrder, Order, OrderQuery, OrderRequest, Position } from './types.js';

/**
 * A real-money account. It works like its sandbox counterpart, on the venue's live endpoint, with keys of its
 * own. `guard()` refuses it unless the trader's limits say `live: true` and set `dailyLossLimit` and
 * `maxOrderSize`.
 */
class LiveBroker implements Broker {
  readonly environment = 'live' as const;
  readonly host: string;

  constructor(
    readonly id: string,
    private readonly engine: Broker,
  ) {
    this.host = engine.host;
    if (engine.testOrder) this.testOrder = (o) => engine.testOrder!(o);
    if (engine.contractMultiplier) this.contractMultiplier = (i) => engine.contractMultiplier!(i);
  }

  testOrder?: (order: NormalizedOrder) => Promise<void>;
  contractMultiplier?: (instrument: InstrumentLike) => Promise<number>;

  private tag = <T extends { broker: string }>(value: T): T => ({ ...value, broker: this.id });
  private tagged = (o: Order | undefined) => (o ? this.tag(o) : undefined);

  normalize(request: OrderRequest): NormalizedOrder {
    return this.engine.normalize(request);
  }
  async placeOrder(order: NormalizedOrder): Promise<Order> {
    return this.tag(await this.engine.placeOrder(order));
  }
  async getOrder(ref: { id?: string; clientOrderId?: string; instrument?: InstrumentLike }): Promise<Order | undefined> {
    return this.tagged(await this.engine.getOrder(ref));
  }
  async listOrders(query?: OrderQuery): Promise<Order[]> {
    return (await this.engine.listOrders(query)).map(this.tag);
  }
  async cancelOrder(ref: { id?: string; clientOrderId?: string; instrument?: InstrumentLike }): Promise<Order | undefined> {
    return this.tagged(await this.engine.cancelOrder(ref));
  }
  cancelAll(instruments?: InstrumentLike[]): Promise<number> {
    return this.engine.cancelAll(instruments);
  }
  async getPositions(): Promise<Position[]> {
    return (await this.engine.getPositions()).map(this.tag);
  }
  async getAccount(): Promise<Account> {
    return { ...this.tag(await this.engine.getAccount()), paper: false };
  }
  quote(instrument: InstrumentLike): Promise<BrokerQuote> {
    return this.engine.quote(instrument);
  }
  async fills(query?: FillQuery & { instruments?: InstrumentLike[] }): Promise<Fill[]> {
    return (await this.engine.fills(query)).map((f) => ({ ...f, provider: this.id }));
  }
}

/**
 * Your live (real-money) Alpaca account, https://api.alpaca.markets, with a live trading key in
 * `ALPACA_LIVE_API_KEY_ID` / `ALPACA_LIVE_API_SECRET_KEY` (deliberately not the paper key's variables).
 */
export class AlpacaLiveBroker extends LiveBroker {
  constructor(options: AlpacaPaperOptions = {}) {
    super('alpaca-live', new AlpacaPaperBroker({ ...options, [LIVE_ENGINE]: true } as AlpacaPaperOptions));
  }
}

/**
 * Your live Binance spot account, https://api.binance.com, with a key that has spot trading enabled in
 * `BINANCE_TRADE_API_KEY` / `BINANCE_TRADE_API_SECRET` (never the read-only `BINANCE_API_KEY` used for imports).
 */
export class BinanceLiveBroker extends LiveBroker {
  constructor(options: BinanceTestnetOptions = {}) {
    super('binance-live', new BinanceTestnetBroker({ ...options, [LIVE_ENGINE]: true } as BinanceTestnetOptions));
  }
}

/** Your live Interactive Brokers account, through your own Client Portal Gateway logged in with your live username. */
export class IbkrLiveBroker extends LiveBroker {
  constructor(options: IbkrPaperOptions = {}) {
    super('ibkr-live', new IbkrPaperBroker({ ...options, [LIVE_ENGINE]: true } as IbkrPaperOptions));
  }
}

/**
 * Your live OANDA fxTrade account, https://api-fxtrade.oanda.com, with a personal access token of that account in
 * `OANDA_LIVE_TOKEN` (deliberately not the practice token's variable) and, when the token has several accounts,
 * `OANDA_LIVE_ACCOUNT_ID`.
 */
export class OandaLiveBroker extends LiveBroker {
  constructor(options: OandaBrokerOptions = {}) {
    super('oanda-live', new OandaPracticeBroker({ ...options, [LIVE_ENGINE]: true } as OandaBrokerOptions));
  }
}
