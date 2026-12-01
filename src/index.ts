export type { AssetClass, Candle, Instrument, Quote, Trade, TradeSide } from './core/types.js';
export {
  AuthenticationError,
  InvalidArgumentError,
  NetworkError,
  NotSupportedError,
  ProviderError,
  RateLimitError,
  TickwireError,
} from './core/errors.js';
export { parseTimeframe, timeframeToMs, type ParsedTimeframe, type Timeframe, type TimeframeUnit } from './core/timeframe.js';
export { instrument, type InstrumentLike, type InstrumentOptions } from './core/instrument.js';
export type { CandleQuery, Provider, ProviderCapabilities, RequestOptions } from './core/provider.js';
export { RateLimiter, type RateLimitOptions } from './core/rate-limiter.js';
export {
  backoffDelay,
  createReconnectingStream,
  type BackoffOptions,
  type ReconnectingStreamConfig,
  type SocketSession,
  type StreamOptions,
  type StreamStatus,
  type TickStream,
  type WebSocketConstructor,
  type WebSocketLike,
} from './core/stream.js';
export { HttpClient, type FetchLike, type HttpClientOptions } from './core/http.js';
export { systemClock, type Clock } from './core/clock.js';
export { CandleBuilder, candlesFromTrades, periodStart } from './core/aggregate.js';
export type { TimeInput } from './core/util.js';

export type { ProviderOptions } from './providers/options.js';
export { BinanceProvider } from './providers/binance.js';
export { CoinbaseProvider } from './providers/coinbase.js';
export { KrakenProvider } from './providers/kraken.js';
export { AlpacaProvider, alpacaTimeframe, type AlpacaOptions } from './providers/alpaca.js';

export * from './indicators/index.js';
export {
  backtest,
  maxDrawdown,
  sharpe,
  type BacktestMetrics,
  type BacktestOptions,
  type BacktestResult,
  type EquityPoint,
  type Fill,
  type RoundTrip,
  type Strategy,
  type StrategyContext,
} from './backtest/backtest.js';
