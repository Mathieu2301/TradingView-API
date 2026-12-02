import type { InstrumentLike } from './instrument.js';
import type { StreamOptions, TickStream } from './stream.js';
import type { Timeframe } from './timeframe.js';
import type { Candle, Quote, Trade } from './types.js';
import type { TimeInput } from './util.js';

export interface CandleQuery {
  /** Oldest candle open time to include. */
  from?: TimeInput;
  /** Newest candle open time to include (default: now). */
  to?: TimeInput;
  /**
   * Maximum number of candles. With `from`, the first `limit` candles after it; without `from`,
   * the latest `limit` candles up to `to`. Default 500 without `from`, unlimited (up to 50 000) with it.
   */
  limit?: number;
  signal?: AbortSignal;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

/** Capabilities of a provider, for feature detection. */
export interface ProviderCapabilities {
  /** Timeframes accepted by `getCandles`. */
  readonly candleTimeframes: readonly Timeframe[];
  /** Timeframes accepted by `streamCandles`. */
  readonly streamTimeframes: readonly Timeframe[];
  /** `true` when `streamCandles` builds candles locally from the trade feed. */
  readonly candlesFromTrades: boolean;
  /** Oldest data reachable by `getCandles`, when the provider caps history (Kraken: last 720 candles). */
  readonly maxHistoryCandles?: number;
  /** `false` when `getQuote` is not available (unset: available). */
  readonly quotes?: boolean;
  /** `false` when `streamTrades` is not available (unset: available). */
  readonly trades?: boolean;
  /** `true` when `streamCandles` polls the history API instead of a push feed (sources made with `defineProvider`). */
  readonly polledCandles?: boolean;
}

/** One interface for every market data source. */
export interface Provider {
  /** Stable id: `binance`, `coinbase`, `kraken`, `alpaca`, or a custom source's id (see `defineProvider`). */
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
  /** Provider-native symbol for an instrument (`BTCUSDT`, `BTC-USD`…). */
  nativeSymbol(instrument: InstrumentLike): string;
  /** Historical candles in ascending time order. The running period, if included, has `closed: false`. */
  getCandles(instrument: InstrumentLike, timeframe: Timeframe, query?: CandleQuery): Promise<Candle[]>;
  /** Best bid/ask (and last price when available). */
  getQuote(instrument: InstrumentLike, options?: RequestOptions): Promise<Quote>;
  /** Live trades. */
  streamTrades(instrument: InstrumentLike, options?: StreamOptions): TickStream<Trade>;
  /** Live candles: an update on each change, `closed: true` once the period is over. */
  streamCandles(instrument: InstrumentLike, timeframe: Timeframe, options?: StreamOptions): TickStream<Candle>;
}
