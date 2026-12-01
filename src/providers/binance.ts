import { systemClock, type Clock } from '../core/clock.js';
import { InvalidArgumentError, NotSupportedError, ProviderError, RateLimitError } from '../core/errors.js';
import { HttpClient, retryAfterMs } from '../core/http.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { CandleQuery, Provider, ProviderCapabilities, RequestOptions } from '../core/provider.js';
import { RateLimiter } from '../core/rate-limiter.js';
import { createReconnectingStream, type StreamOptions, type TickStream, type WebSocketConstructor } from '../core/stream.js';
import type { Timeframe } from '../core/timeframe.js';
import type { Candle, Quote, Trade } from '../core/types.js';
import { isRecord, num } from '../core/util.js';
import type { ProviderOptions } from './options.js';
import { collectCandles, normalizeCandles, resolveQuery } from './paging.js';

const ID = 'binance';
const TIMEFRAMES = ['1s', '1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w', '1M'] as const satisfies readonly Timeframe[];

/** Weights from the Binance Spot API docs (GET /api/v3/klines and /api/v3/ticker/24hr for one symbol). */
const KLINES_WEIGHT = 2;
const TICKER_WEIGHT = 2;

/**
 * Binance Spot public market data (REST + WebSocket streams), no API key needed.
 *
 * Binance limits REST usage to 6 000 request weight per minute per IP; the default client-side budget is
 * half of that. Binance is not available in every country: residents of the United States should use
 * Binance.US through `baseUrl: 'https://api.binance.us'` and `wsUrl: 'wss://stream.binance.us:9443'`,
 * within Binance.US terms.
 */
export class BinanceProvider implements Provider {
  readonly id = ID;
  readonly capabilities: ProviderCapabilities = {
    candleTimeframes: TIMEFRAMES,
    streamTimeframes: TIMEFRAMES,
    candlesFromTrades: false,
  };

  private readonly http: HttpClient;
  private readonly clock: Clock;
  private readonly wsUrl: string;
  private readonly WebSocket: WebSocketConstructor | undefined;

  constructor(options: ProviderOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.wsUrl = (options.wsUrl ?? 'wss://stream.binance.com:9443').replace(/\/$/, '');
    this.WebSocket = options.WebSocket;
    this.http = new HttpClient({
      provider: ID,
      baseUrl: options.baseUrl ?? 'https://api.binance.com',
      limiter: new RateLimiter(options.rateLimit ?? { capacity: 1_000, refillPerSecond: 50 }, this.clock),
      clock: this.clock,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.retries !== undefined ? { retries: options.retries } : {}),
      mapError: (status, body, headers) => {
        const after = retryAfterMs(headers);
        if (status === 418) {
          return new RateLimitError('binance: IP banned for exceeding rate limits (HTTP 418)', {
            provider: ID,
            retryAfterMs: Infinity,
          });
        }
        if (status === 429) {
          return new RateLimitError('binance: rate limited (HTTP 429)', { provider: ID, ...(after !== undefined ? { retryAfterMs: after } : {}) });
        }
        if (isRecord(body) && typeof body.msg === 'string') {
          return new ProviderError(`binance: ${body.msg}`, { provider: ID, status, code: String(body.code) });
        }
        return undefined;
      },
    });
  }

  nativeSymbol(input: InstrumentLike): string {
    const inst = toInstrument(input);
    if (inst.native) return inst.native;
    if (inst.assetClass !== 'crypto') throw new NotSupportedError(`binance: only crypto pairs are available (got ${inst.symbol})`, { provider: ID });
    return `${inst.base}${inst.quote}`;
  }

  private checkTimeframe(timeframe: Timeframe): string {
    if (!(TIMEFRAMES as readonly string[]).includes(timeframe)) {
      throw new NotSupportedError(`binance: timeframe ${timeframe} is not supported (use ${TIMEFRAMES.join(', ')})`, { provider: ID });
    }
    return timeframe;
  }

  async getCandles(input: InstrumentLike, timeframe: Timeframe, query: CandleQuery = {}): Promise<Candle[]> {
    const symbol = this.nativeSymbol(input);
    const interval = this.checkTimeframe(timeframe);
    const q = resolveQuery(query, this.clock.now());
    const fetchPage = async (params: Record<string, number>, signal?: AbortSignal) => {
      const rows = await this.http.get<unknown>('/api/v3/klines', { symbol, interval, ...params }, { weight: KLINES_WEIGHT, ...(signal ? { signal } : {}) });
      if (!Array.isArray(rows)) throw new ProviderError('binance: unexpected klines payload', { provider: ID });
      const now = this.clock.now();
      return rows.map((row) => this.parseKline(row, now));
    };
    const candles = await collectCandles(
      {
        pageSize: 1000,
        shortPageIsLast: { forward: true, backward: true },
        forward: (from, to, n, signal) => fetchPage({ startTime: from, endTime: to, limit: n }, signal),
        backward: (to, n, signal) => fetchPage({ endTime: to, limit: n }, signal),
      },
      q,
      query.signal,
    );
    return normalizeCandles(candles);
  }

  private parseKline(row: unknown, now: number): Candle {
    if (!Array.isArray(row) || row.length < 7) throw new ProviderError('binance: unexpected kline row', { provider: ID });
    return {
      time: num(row[0], 'open time', ID),
      open: num(row[1], 'open', ID),
      high: num(row[2], 'high', ID),
      low: num(row[3], 'low', ID),
      close: num(row[4], 'close', ID),
      volume: num(row[5], 'volume', ID),
      closed: num(row[6], 'close time', ID) < now,
    };
  }

  async getQuote(input: InstrumentLike, options: RequestOptions = {}): Promise<Quote> {
    const inst = toInstrument(input);
    const body = await this.http.get<unknown>('/api/v3/ticker/24hr', { symbol: this.nativeSymbol(inst) }, { weight: TICKER_WEIGHT, ...options });
    if (!isRecord(body)) throw new ProviderError('binance: unexpected ticker payload', { provider: ID });
    return {
      instrument: inst,
      time: typeof body.closeTime === 'number' ? body.closeTime : this.clock.now(),
      bid: num(body.bidPrice, 'bidPrice', ID),
      ask: num(body.askPrice, 'askPrice', ID),
      bidSize: num(body.bidQty, 'bidQty', ID),
      askSize: num(body.askQty, 'askQty', ID),
      last: num(body.lastPrice, 'lastPrice', ID),
    };
  }

  private stream<T>(path: string, options: StreamOptions, parse: (msg: Record<string, unknown>) => T[]): TickStream<T> {
    return createReconnectingStream<T>({
      // Binance sends no application heartbeat: a quiet pair is not a dead connection.
      idleTimeoutMs: 0,
      ...options,
      provider: ID,
      url: `${this.wsUrl}/ws/${path}`,
      clock: this.clock,
      ...(this.WebSocket ? { WebSocket: this.WebSocket } : {}),
      session: {
        onOpen: () => undefined,
        onMessage: (msg) => {
          if (!isRecord(msg)) return [];
          if (isRecord(msg.error) || (typeof msg.code === 'number' && typeof msg.msg === 'string')) {
            const err = isRecord(msg.error) ? msg.error : msg;
            throw new ProviderError(`binance: ${String(err.msg)}`, { provider: ID, code: String(err.code) });
          }
          return parse(msg);
        },
      },
    });
  }

  streamTrades(input: InstrumentLike, options: StreamOptions = {}): TickStream<Trade> {
    const inst = toInstrument(input);
    return this.stream(`${this.nativeSymbol(inst).toLowerCase()}@trade`, options, (msg) => {
      if (msg.e !== 'trade') return [];
      return [
        {
          instrument: inst,
          id: String(msg.t),
          time: num(msg.T, 'trade time', ID),
          price: num(msg.p, 'price', ID),
          size: num(msg.q, 'quantity', ID),
          // m = buyer is the maker, so the aggressor sold.
          side: msg.m ? 'sell' : 'buy',
        },
      ];
    });
  }

  streamCandles(input: InstrumentLike, timeframe: Timeframe, options: StreamOptions = {}): TickStream<Candle> {
    const interval = this.checkTimeframe(timeframe);
    const symbol = this.nativeSymbol(input).toLowerCase();
    if (!symbol) throw new InvalidArgumentError('binance: empty symbol');
    return this.stream(`${symbol}@kline_${interval}`, options, (msg) => {
      if (msg.e !== 'kline' || !isRecord(msg.k)) return [];
      const k = msg.k;
      return [
        {
          time: num(k.t, 'open time', ID),
          open: num(k.o, 'open', ID),
          high: num(k.h, 'high', ID),
          low: num(k.l, 'low', ID),
          close: num(k.c, 'close', ID),
          volume: num(k.v, 'volume', ID),
          closed: k.x === true,
        },
      ];
    });
  }
}
