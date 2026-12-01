import { CandleBuilder } from '../core/aggregate.js';
import { systemClock, type Clock } from '../core/clock.js';
import { NotSupportedError, ProviderError } from '../core/errors.js';
import { HttpClient } from '../core/http.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { CandleQuery, Provider, ProviderCapabilities, RequestOptions } from '../core/provider.js';
import { RateLimiter } from '../core/rate-limiter.js';
import { createReconnectingStream, type StreamOptions, type TickStream, type WebSocketConstructor } from '../core/stream.js';
import { parseTimeframe, type Timeframe } from '../core/timeframe.js';
import type { Candle, Quote, Trade } from '../core/types.js';
import { isoMs, isRecord, num } from '../core/util.js';
import type { ProviderOptions } from './options.js';
import { collectCandles, normalizeCandles, resolveQuery } from './paging.js';

const ID = 'coinbase';
const GRANULARITY: Record<string, number> = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '6h': 21600, '1d': 86400 };
const TIMEFRAMES = Object.keys(GRANULARITY) as Timeframe[];
const STREAM_TIMEFRAMES = ['1s', '5s', '15s', '30s', '1m', '5m', '15m', '30m', '1h', '4h', '6h', '1d'] as const satisfies readonly Timeframe[];
const PAGE = 300;

/**
 * Coinbase Exchange public market data (REST + WebSocket feed), no API key needed.
 *
 * Public REST endpoints are limited per IP (10 requests per second, bursts of 15, per the Exchange docs);
 * the default client-side budget is 8 per second. Coinbase Exchange has no candle channel:
 * `streamCandles` builds candles locally from the `matches` channel.
 */
export class CoinbaseProvider implements Provider {
  readonly id = ID;
  readonly capabilities: ProviderCapabilities = {
    candleTimeframes: TIMEFRAMES,
    streamTimeframes: STREAM_TIMEFRAMES,
    candlesFromTrades: true,
  };

  private readonly http: HttpClient;
  private readonly clock: Clock;
  private readonly wsUrl: string;
  private readonly WebSocket: WebSocketConstructor | undefined;

  constructor(options: ProviderOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.wsUrl = options.wsUrl ?? 'wss://ws-feed.exchange.coinbase.com';
    this.WebSocket = options.WebSocket;
    this.http = new HttpClient({
      provider: ID,
      baseUrl: options.baseUrl ?? 'https://api.exchange.coinbase.com',
      limiter: new RateLimiter(options.rateLimit ?? { capacity: 10, refillPerSecond: 8 }, this.clock),
      clock: this.clock,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.retries !== undefined ? { retries: options.retries } : {}),
      mapError: (status, body) => {
        if (status !== 429 && isRecord(body) && typeof body.message === 'string') {
          return new ProviderError(`coinbase: ${body.message}`, { provider: ID, status });
        }
        return undefined;
      },
    });
  }

  nativeSymbol(input: InstrumentLike): string {
    const inst = toInstrument(input);
    if (inst.native) return inst.native;
    if (inst.assetClass !== 'crypto') throw new NotSupportedError(`coinbase: only crypto pairs are available (got ${inst.symbol})`, { provider: ID });
    return `${inst.base}-${inst.quote}`;
  }

  async getCandles(input: InstrumentLike, timeframe: Timeframe, query: CandleQuery = {}): Promise<Candle[]> {
    const product = this.nativeSymbol(input);
    const granularity = GRANULARITY[timeframe];
    if (granularity === undefined) {
      throw new NotSupportedError(`coinbase: timeframe ${timeframe} is not supported (use ${TIMEFRAMES.join(', ')})`, { provider: ID });
    }
    const step = granularity * 1000;
    const q = resolveQuery(query, this.clock.now());
    const fetchWindow = async (start: number, end: number, signal?: AbortSignal) => {
      const rows = await this.http.get<unknown>(
        `/products/${encodeURIComponent(product)}/candles`,
        { granularity, start: new Date(start).toISOString(), end: new Date(end).toISOString() },
        signal ? { signal } : {},
      );
      if (!Array.isArray(rows)) throw new ProviderError('coinbase: unexpected candles payload', { provider: ID });
      const now = this.clock.now();
      return normalizeCandles(rows.map((row) => parseRow(row, step, now)));
    };
    const floor = (t: number) => Math.floor(t / step) * step;
    const candles = await collectCandles(
      {
        pageSize: PAGE,
        forward: async (from, to, n, signal) => {
          // Skip empty windows (before listing, or no trades) until data or the end of the range.
          for (let start = Math.ceil(from / step) * step; start <= to; start += n * step) {
            const page = await fetchWindow(start, Math.min(to, start + (n - 1) * step), signal);
            if (page.length > 0) return page;
          }
          return [];
        },
        backward: async (to, n, signal) => {
          const end = floor(to);
          return (await fetchWindow(end - (n - 1) * step, end, signal)).slice(-n);
        },
      },
      q,
      query.signal,
    );
    return normalizeCandles(candles);
  }

  async getQuote(input: InstrumentLike, options: RequestOptions = {}): Promise<Quote> {
    const inst = toInstrument(input);
    const product = encodeURIComponent(this.nativeSymbol(inst));
    const [book, ticker] = await Promise.all([
      this.http.get<unknown>(`/products/${product}/book`, { level: 1 }, options),
      this.http.get<unknown>(`/products/${product}/ticker`, {}, options),
    ]);
    if (!isRecord(book) || !Array.isArray(book.bids) || !Array.isArray(book.asks) || !isRecord(ticker)) {
      throw new ProviderError('coinbase: unexpected book/ticker payload', { provider: ID });
    }
    const bid = book.bids[0] as unknown[] | undefined;
    const ask = book.asks[0] as unknown[] | undefined;
    if (!Array.isArray(bid) || !Array.isArray(ask)) throw new ProviderError('coinbase: empty order book', { provider: ID });
    return {
      instrument: inst,
      time: typeof book.time === 'string' ? isoMs(book.time, 'time', ID) : isoMs(ticker.time, 'time', ID),
      bid: num(bid[0], 'bid', ID),
      bidSize: num(bid[1], 'bid size', ID),
      ask: num(ask[0], 'ask', ID),
      askSize: num(ask[1], 'ask size', ID),
      last: num(ticker.price, 'price', ID),
    };
  }

  private matches<T>(product: string, options: StreamOptions, onTrade: (trade: Omit<Trade, 'instrument'>) => T[], onHeartbeat: (time: number) => T[]): TickStream<T> {
    return createReconnectingStream<T>({
      ...options,
      provider: ID,
      url: this.wsUrl,
      clock: this.clock,
      ...(this.WebSocket ? { WebSocket: this.WebSocket } : {}),
      session: {
        onOpen: (send) => send({ type: 'subscribe', product_ids: [product], channels: ['matches', 'heartbeat'] }),
        onMessage: (msg) => {
          if (!isRecord(msg)) return [];
          if (msg.type === 'error') {
            throw new ProviderError(`coinbase: ${String(msg.message)}${msg.reason ? ` (${String(msg.reason)})` : ''}`, { provider: ID });
          }
          if (msg.type === 'heartbeat' && typeof msg.time === 'string') return onHeartbeat(isoMs(msg.time, 'time', ID));
          // `last_match` replays the previous trade on (re)subscription: skipped to avoid duplicates.
          if (msg.type !== 'match' || msg.product_id !== product) return [];
          return onTrade({
            id: String(msg.trade_id),
            time: isoMs(msg.time, 'time', ID),
            price: num(msg.price, 'price', ID),
            size: num(msg.size, 'size', ID),
            // `side` is the maker order side; the aggressor took the other side.
            side: msg.side === 'buy' ? 'sell' : 'buy',
          });
        },
      },
    });
  }

  streamTrades(input: InstrumentLike, options: StreamOptions = {}): TickStream<Trade> {
    const inst = toInstrument(input);
    return this.matches<Trade>(this.nativeSymbol(inst), options, (t) => [{ instrument: inst, ...t }], () => []);
  }

  streamCandles(input: InstrumentLike, timeframe: Timeframe, options: StreamOptions = {}): TickStream<Candle> {
    if (!(STREAM_TIMEFRAMES as readonly string[]).includes(timeframe)) {
      parseTimeframe(timeframe);
      throw new NotSupportedError(`coinbase: stream timeframe ${timeframe} is not supported (use ${STREAM_TIMEFRAMES.join(', ')})`, { provider: ID });
    }
    const builder = new CandleBuilder(timeframe);
    return this.matches<Candle>(this.nativeSymbol(input), options, (t) => builder.update(t), (time) => builder.flush(time));
  }
}

function parseRow(row: unknown, step: number, now: number): Candle {
  // [time (s), low, high, open, close, volume]
  if (!Array.isArray(row) || row.length < 6) throw new ProviderError('coinbase: unexpected candle row', { provider: ID });
  const time = num(row[0], 'time', ID) * 1000;
  return {
    time,
    low: num(row[1], 'low', ID),
    high: num(row[2], 'high', ID),
    open: num(row[3], 'open', ID),
    close: num(row[4], 'close', ID),
    volume: num(row[5], 'volume', ID),
    closed: time + step <= now,
  };
}
