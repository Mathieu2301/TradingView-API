import { systemClock, type Clock } from '../core/clock.js';
import { NotSupportedError, ProviderError, RateLimitError } from '../core/errors.js';
import { HttpClient } from '../core/http.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { CandleQuery, Provider, ProviderCapabilities, RequestOptions } from '../core/provider.js';
import { RateLimiter } from '../core/rate-limiter.js';
import { createReconnectingStream, type StreamOptions, type TickStream, type WebSocketConstructor } from '../core/stream.js';
import type { Timeframe } from '../core/timeframe.js';
import type { Candle, Quote, Trade } from '../core/types.js';
import { isoMs, isRecord, num } from '../core/util.js';
import type { ProviderOptions } from './options.js';
import { collectCandles, normalizeCandles, resolveQuery } from './paging.js';

const ID = 'kraken';
const INTERVAL: Record<string, number> = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1d': 1440, '1w': 10080, '15d': 21600 };
const TIMEFRAMES = Object.keys(INTERVAL) as Timeframe[];
const MAX_HISTORY = 720;

/**
 * Kraken Spot public market data (REST + WebSocket v2), no API key needed.
 *
 * Kraken's OHLC endpoint only returns the most recent 720 candles of each timeframe, whatever `from` is;
 * older history is not available through it. Public REST calls are throttled per IP; the default
 * client-side budget is 1 request per second with bursts of 3.
 */
export class KrakenProvider implements Provider {
  readonly id = ID;
  readonly capabilities: ProviderCapabilities = {
    candleTimeframes: TIMEFRAMES,
    streamTimeframes: TIMEFRAMES,
    candlesFromTrades: false,
    maxHistoryCandles: MAX_HISTORY,
  };

  private readonly http: HttpClient;
  private readonly clock: Clock;
  private readonly wsUrl: string;
  private readonly WebSocket: WebSocketConstructor | undefined;

  constructor(options: ProviderOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.wsUrl = options.wsUrl ?? 'wss://ws.kraken.com/v2';
    this.WebSocket = options.WebSocket;
    this.http = new HttpClient({
      provider: ID,
      baseUrl: options.baseUrl ?? 'https://api.kraken.com',
      limiter: new RateLimiter(options.rateLimit ?? { capacity: 3, refillPerSecond: 1 }, this.clock),
      clock: this.clock,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.retries !== undefined ? { retries: options.retries } : {}),
      mapError: (status, body) => {
        const message = errorMessage(body);
        return message && status !== 429 ? new ProviderError(`kraken: ${message}`, { provider: ID, status }) : undefined;
      },
    });
  }

  nativeSymbol(input: InstrumentLike): string {
    const inst = toInstrument(input);
    if (inst.native) return inst.native;
    if (inst.assetClass !== 'crypto') throw new NotSupportedError(`kraken: only crypto pairs are available (got ${inst.symbol})`, { provider: ID });
    return `${inst.base}/${inst.quote}`;
  }

  /** Kraken answers HTTP 200 with an `error` array; turn it into typed errors and return `result`. */
  private async call(path: string, query: Record<string, string | number | undefined>, options: RequestOptions = {}): Promise<Record<string, unknown>> {
    const body = await this.http.get<unknown>(path, query, options);
    const message = errorMessage(body);
    if (message) {
      if (/rate limit|too many requests/i.test(message)) throw new RateLimitError(`kraken: ${message}`, { provider: ID });
      throw new ProviderError(`kraken: ${message}`, { provider: ID, code: message.split(':')[0] ?? message });
    }
    if (!isRecord(body) || !isRecord(body.result)) throw new ProviderError('kraken: unexpected payload', { provider: ID });
    return body.result;
  }

  async getCandles(input: InstrumentLike, timeframe: Timeframe, query: CandleQuery = {}): Promise<Candle[]> {
    const pair = this.nativeSymbol(input);
    const interval = INTERVAL[timeframe];
    if (interval === undefined) {
      throw new NotSupportedError(`kraken: timeframe ${timeframe} is not supported (use ${TIMEFRAMES.join(', ')})`, { provider: ID });
    }
    const q = resolveQuery(query, this.clock.now());
    // One response holds everything Kraken serves (the latest 720 candles): fetch it once per call.
    let all: Promise<Candle[]> | undefined;
    const load = (signal?: AbortSignal) =>
      (all ??= this.call('/0/public/OHLC', { pair, interval }, signal ? { signal } : {}).then((result) => {
        const key = Object.keys(result).find((k) => k !== 'last');
        const rows = key === undefined ? undefined : result[key];
        if (!Array.isArray(rows)) throw new ProviderError('kraken: unexpected OHLC payload', { provider: ID });
        const now = this.clock.now();
        const step = interval * 60_000;
        return normalizeCandles(
          rows.map((row: unknown) => {
            // [time (s), open, high, low, close, vwap, volume, count]
            if (!Array.isArray(row) || row.length < 7) throw new ProviderError('kraken: unexpected OHLC row', { provider: ID });
            const time = num(row[0], 'time', ID) * 1000;
            return {
              time,
              open: num(row[1], 'open', ID),
              high: num(row[2], 'high', ID),
              low: num(row[3], 'low', ID),
              close: num(row[4], 'close', ID),
              volume: num(row[6], 'volume', ID),
              closed: time + step <= now,
            };
          }),
        );
      }));
    const candles = await collectCandles(
      {
        pageSize: MAX_HISTORY + 1, // 720 committed candles plus the running one
        shortPageIsLast: { forward: true, backward: true },
        forward: async (from, to, n, signal) => (await load(signal)).filter((c) => c.time >= from && c.time <= to).slice(0, n),
        backward: async (to, n, signal) => (await load(signal)).filter((c) => c.time <= to).slice(-n),
      },
      q,
      query.signal,
    );
    return normalizeCandles(candles);
  }

  async getQuote(input: InstrumentLike, options: RequestOptions = {}): Promise<Quote> {
    const inst = toInstrument(input);
    const result = await this.call('/0/public/Ticker', { pair: this.nativeSymbol(inst) }, options);
    const t = Object.values(result)[0];
    if (!isRecord(t) || !Array.isArray(t.a) || !Array.isArray(t.b) || !Array.isArray(t.c)) {
      throw new ProviderError('kraken: unexpected ticker payload', { provider: ID });
    }
    return {
      instrument: inst,
      // The ticker carries no timestamp: local receive time.
      time: this.clock.now(),
      ask: num(t.a[0], 'ask', ID),
      askSize: num(t.a[2], 'ask lot volume', ID),
      bid: num(t.b[0], 'bid', ID),
      bidSize: num(t.b[2], 'bid lot volume', ID),
      last: num(t.c[0], 'last', ID),
    };
  }

  private stream<T>(params: Record<string, unknown>, options: StreamOptions, parse: (data: Record<string, unknown>[], type: string) => T[]): TickStream<T> {
    const channel = params.channel;
    return createReconnectingStream<T>({
      ...options,
      provider: ID,
      url: this.wsUrl,
      clock: this.clock,
      ...(this.WebSocket ? { WebSocket: this.WebSocket } : {}),
      session: {
        onOpen: (send) => send({ method: 'subscribe', params: { ...params, snapshot: false } }),
        onMessage: (msg) => {
          if (!isRecord(msg)) return [];
          if (msg.method === 'subscribe' && msg.success === false) {
            throw new ProviderError(`kraken: subscription rejected (${String(msg.error)})`, { provider: ID });
          }
          if (msg.channel !== channel || !Array.isArray(msg.data)) return [];
          return parse(msg.data.filter(isRecord), String(msg.type));
        },
      },
    });
  }

  streamTrades(input: InstrumentLike, options: StreamOptions = {}): TickStream<Trade> {
    const inst = toInstrument(input);
    const symbol = this.nativeSymbol(inst);
    return this.stream<Trade>({ channel: 'trade', symbol: [symbol] }, options, (data) =>
      data
        .filter((d) => d.symbol === symbol)
        .map((d) => ({
          instrument: inst,
          id: String(d.trade_id),
          time: isoMs(d.timestamp, 'timestamp', ID),
          price: num(d.price, 'price', ID),
          size: num(d.qty, 'qty', ID),
          ...(d.side === 'buy' || d.side === 'sell' ? { side: d.side } : {}),
        })),
    );
  }

  streamCandles(input: InstrumentLike, timeframe: Timeframe, options: StreamOptions = {}): TickStream<Candle> {
    const symbol = this.nativeSymbol(input);
    const interval = INTERVAL[timeframe];
    if (interval === undefined) {
      throw new NotSupportedError(`kraken: timeframe ${timeframe} is not supported (use ${TIMEFRAMES.join(', ')})`, { provider: ID });
    }
    // Kraken pushes the running candle on every change; a new period start closes the previous one.
    let last: Candle | undefined;
    return this.stream<Candle>({ channel: 'ohlc', symbol: [symbol], interval }, options, (data) => {
      const out: Candle[] = [];
      for (const d of data) {
        if (d.symbol !== symbol || num(d.interval, 'interval', ID) !== interval) continue;
        const candle: Candle = {
          time: isoMs(d.interval_begin, 'interval_begin', ID),
          open: num(d.open, 'open', ID),
          high: num(d.high, 'high', ID),
          low: num(d.low, 'low', ID),
          close: num(d.close, 'close', ID),
          volume: num(d.volume, 'volume', ID),
          closed: false,
        };
        if (last && candle.time < last.time) continue;
        if (last && candle.time > last.time) out.push({ ...last, closed: true });
        last = candle;
        out.push(candle);
      }
      return out;
    });
  }
}

function errorMessage(body: unknown): string | undefined {
  if (isRecord(body) && Array.isArray(body.error) && body.error.length > 0) return body.error.map(String).join('; ');
  return undefined;
}
