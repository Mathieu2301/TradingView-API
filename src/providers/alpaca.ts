import { systemClock, type Clock } from '../core/clock.js';
import { AuthenticationError, NotSupportedError, ProviderError } from '../core/errors.js';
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

const ID = 'alpaca';
const COMMON_TIMEFRAMES = ['1m', '5m', '15m', '30m', '1h', '2h', '4h', '1d', '1w', '1M'] as const satisfies readonly Timeframe[];
const PAGE = 10_000;
const EARLIEST = Date.UTC(2015, 0, 1);

export interface AlpacaOptions extends ProviderOptions {
  /** API key id (default: `APCA_API_KEY_ID` environment variable). */
  keyId?: string;
  /** API secret key (default: `APCA_API_SECRET_KEY` environment variable). */
  secretKey?: string;
  /** Data feed: `iex` (free plan) or `sip` (paid plans). Default `iex`. */
  feed?: 'iex' | 'sip' | (string & {});
  /** Corporate action adjustment for bars (default `raw`). */
  adjustment?: 'raw' | 'split' | 'dividend' | 'all';
}

/** Alpaca timeframe string for a tickwire timeframe (`5m` → `5Min`), or undefined if Alpaca has no equivalent. */
export function alpacaTimeframe(timeframe: string): string | undefined {
  const match = /^([1-9]\d*)([mhdwM])$/.exec(timeframe);
  if (!match) return undefined;
  const n = Number(match[1]);
  switch (match[2]) {
    case 'm':
      return n <= 59 ? `${n}Min` : undefined;
    case 'h':
      return n <= 23 ? `${n}Hour` : undefined;
    case 'd':
      return n === 1 ? '1Day' : undefined;
    case 'w':
      return n === 1 ? '1Week' : undefined;
    case 'M':
      return [1, 2, 3, 4, 6, 12].includes(n) ? `${n}Month` : undefined;
    default:
      return undefined;
  }
}

/**
 * Alpaca Market Data API v2 for US stocks. Needs a free Alpaca account and API key
 * (`APCA_API_KEY_ID` / `APCA_API_SECRET_KEY`). The free plan serves the IEX feed and allows
 * 200 requests per minute; the default client-side budget is 180 per minute. The free plan also allows
 * a single WebSocket connection at a time: run one stream per account.
 */
export class AlpacaProvider implements Provider {
  readonly id = ID;
  readonly capabilities: ProviderCapabilities = {
    candleTimeframes: COMMON_TIMEFRAMES,
    streamTimeframes: ['1m'],
    candlesFromTrades: false,
  };

  private readonly http: HttpClient;
  private readonly clock: Clock;
  private readonly wsUrl: string;
  private readonly WebSocket: WebSocketConstructor | undefined;
  private readonly keyId: string | undefined;
  private readonly secretKey: string | undefined;
  private readonly feed: string;
  private readonly adjustment: string;

  constructor(options: AlpacaOptions = {}) {
    const env = typeof process !== 'undefined' ? process.env : {};
    this.keyId = options.keyId ?? env.APCA_API_KEY_ID;
    this.secretKey = options.secretKey ?? env.APCA_API_SECRET_KEY;
    this.feed = options.feed ?? 'iex';
    this.adjustment = options.adjustment ?? 'raw';
    this.clock = options.clock ?? systemClock;
    this.wsUrl = (options.wsUrl ?? 'wss://stream.data.alpaca.markets/v2').replace(/\/$/, '');
    this.WebSocket = options.WebSocket;
    this.http = new HttpClient({
      provider: ID,
      baseUrl: options.baseUrl ?? 'https://data.alpaca.markets',
      limiter: new RateLimiter(options.rateLimit ?? { capacity: 10, refillPerSecond: 3 }, this.clock),
      clock: this.clock,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.retries !== undefined ? { retries: options.retries } : {}),
      mapError: (status, body) => {
        const message = isRecord(body) && typeof body.message === 'string' ? body.message : typeof body === 'string' ? body.trim().slice(0, 120) : undefined;
        if (status === 401 || status === 403) {
          return new AuthenticationError(`alpaca: credentials rejected (HTTP ${status}${message ? `: ${message}` : ''})`, { provider: ID });
        }
        if (status !== 429 && message) return new ProviderError(`alpaca: ${message}`, { provider: ID, status });
        return undefined;
      },
    });
  }

  private credentials(): Record<string, string> {
    if (!this.keyId || !this.secretKey) {
      throw new AuthenticationError(
        'alpaca: missing API key. Set APCA_API_KEY_ID and APCA_API_SECRET_KEY, or pass keyId and secretKey.',
        { provider: ID },
      );
    }
    return { 'APCA-API-KEY-ID': this.keyId, 'APCA-API-SECRET-KEY': this.secretKey };
  }

  nativeSymbol(input: InstrumentLike): string {
    const inst = toInstrument(input);
    if (inst.native) return inst.native;
    if (inst.assetClass !== 'stock') throw new NotSupportedError(`alpaca: only US stocks are supported in tickwire 0.1 (got ${inst.symbol})`, { provider: ID });
    return inst.base;
  }

  async getCandles(input: InstrumentLike, timeframe: Timeframe, query: CandleQuery = {}): Promise<Candle[]> {
    const symbol = this.nativeSymbol(input);
    const tf = alpacaTimeframe(timeframe);
    if (!tf) throw new NotSupportedError(`alpaca: timeframe ${timeframe} is not supported`, { provider: ID });
    const headers = this.credentials();
    const step = parseTimeframe(timeframe).ms;
    const q = resolveQuery(query, this.clock.now());

    // Alpaca pages with next_page_token inside one [start, end] window.
    const fetchBars = async (start: number, end: number, n: number, sort: 'asc' | 'desc', signal?: AbortSignal): Promise<Candle[]> => {
      const out: Candle[] = [];
      let pageToken: string | undefined;
      do {
        const body = await this.http.get<unknown>(
          `/v2/stocks/${encodeURIComponent(symbol)}/bars`,
          {
            timeframe: tf,
            start: new Date(start).toISOString(),
            end: new Date(end).toISOString(),
            limit: Math.min(PAGE, n - out.length),
            feed: this.feed,
            adjustment: this.adjustment,
            sort,
            page_token: pageToken,
          },
          { headers, ...(signal ? { signal } : {}) },
        );
        if (!isRecord(body)) throw new ProviderError('alpaca: unexpected bars payload', { provider: ID });
        const now = this.clock.now();
        for (const bar of Array.isArray(body.bars) ? body.bars : []) out.push(parseBar(bar, step, now));
        pageToken = typeof body.next_page_token === 'string' && body.next_page_token ? body.next_page_token : undefined;
      } while (pageToken && out.length < n);
      return normalizeCandles(out);
    };

    const candles = await collectCandles(
      {
        pageSize: PAGE,
        // Forward pages cover the whole [from, to] window; backward pages are window-limited.
        shortPageIsLast: { forward: true, backward: false },
        forward: (from, to, n, signal) => fetchBars(from, to, n, 'asc', signal),
        backward: async (to, n, signal) => {
          // Markets are closed most of the time: look back well beyond n periods.
          const start = Math.max(EARLIEST, to - n * step * 5 - 7 * 86_400_000);
          if (start >= to) return [];
          return (await fetchBars(start, to, n, 'desc', signal)).slice(-n);
        },
      },
      q,
      query.signal,
    );
    return normalizeCandles(candles);
  }

  async getQuote(input: InstrumentLike, options: RequestOptions = {}): Promise<Quote> {
    const inst = toInstrument(input);
    const body = await this.http.get<unknown>(
      `/v2/stocks/${encodeURIComponent(this.nativeSymbol(inst))}/snapshot`,
      { feed: this.feed },
      { headers: this.credentials(), ...options },
    );
    if (!isRecord(body) || !isRecord(body.latestQuote)) throw new ProviderError('alpaca: unexpected snapshot payload', { provider: ID });
    const quote = body.latestQuote;
    const trade = isRecord(body.latestTrade) ? body.latestTrade : undefined;
    return {
      instrument: inst,
      time: isoMs(quote.t, 'quote time', ID),
      bid: num(quote.bp, 'bid', ID),
      bidSize: num(quote.bs, 'bid size', ID),
      ask: num(quote.ap, 'ask', ID),
      askSize: num(quote.as, 'ask size', ID),
      ...(trade ? { last: num(trade.p, 'last', ID) } : {}),
    };
  }

  private stream<T>(channel: 'trades' | 'bars', symbol: string, options: StreamOptions, parse: (msg: Record<string, unknown>) => T[]): TickStream<T> {
    const { 'APCA-API-KEY-ID': key, 'APCA-API-SECRET-KEY': secret } = this.credentials();
    return createReconnectingStream<T>({
      // Alpaca sends nothing while the market is closed.
      idleTimeoutMs: 0,
      ...options,
      provider: ID,
      url: `${this.wsUrl}/${this.feed}`,
      clock: this.clock,
      ...(this.WebSocket ? { WebSocket: this.WebSocket } : {}),
      session: {
        onOpen: () => undefined,
        onMessage: (batch, send) => {
          const out: T[] = [];
          for (const msg of Array.isArray(batch) ? batch : [batch]) {
            if (!isRecord(msg)) continue;
            if (msg.T === 'success' && msg.msg === 'connected') send({ action: 'auth', key, secret });
            else if (msg.T === 'success' && msg.msg === 'authenticated') send({ action: 'subscribe', [channel]: [symbol] });
            else if (msg.T === 'error') {
              const code = Number(msg.code);
              const text = `alpaca: ${String(msg.msg)} (code ${String(msg.code)})`;
              throw code === 401 || code === 402 || code === 403
                ? new AuthenticationError(text, { provider: ID })
                : new ProviderError(text, { provider: ID, code: String(msg.code) });
            } else out.push(...parse(msg));
          }
          return out;
        },
      },
    });
  }

  streamTrades(input: InstrumentLike, options: StreamOptions = {}): TickStream<Trade> {
    const inst = toInstrument(input);
    const symbol = this.nativeSymbol(inst);
    return this.stream<Trade>('trades', symbol, options, (m) =>
      m.T === 't' && m.S === symbol
        ? [{ instrument: inst, id: String(m.i), time: isoMs(m.t, 'time', ID), price: num(m.p, 'price', ID), size: num(m.s, 'size', ID) }]
        : [],
    );
  }

  streamCandles(input: InstrumentLike, timeframe: Timeframe, options: StreamOptions = {}): TickStream<Candle> {
    if (timeframe !== '1m') {
      throw new NotSupportedError('alpaca: the bar stream only carries 1-minute bars (aggregate them, or stream trades with CandleBuilder)', { provider: ID });
    }
    const symbol = this.nativeSymbol(input);
    // `b` = minute bar when the minute is over; `u` = late correction of a bar already sent.
    return this.stream<Candle>('bars', symbol, options, (m) =>
      (m.T === 'b' || m.T === 'u') && m.S === symbol ? [{ ...parseBar(m, 0, Infinity), closed: true }] : [],
    );
  }
}

function parseBar(bar: unknown, step: number, now: number): Candle {
  if (!isRecord(bar)) throw new ProviderError('alpaca: unexpected bar', { provider: ID });
  const time = isoMs(bar.t, 'bar time', ID);
  return {
    time,
    open: num(bar.o, 'open', ID),
    high: num(bar.h, 'high', ID),
    low: num(bar.l, 'low', ID),
    close: num(bar.c, 'close', ID),
    volume: num(bar.v, 'volume', ID),
    closed: time + step <= now,
  };
}
