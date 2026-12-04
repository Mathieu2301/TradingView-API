export type { AssetClass, Candle, Instrument, Quote, Trade, TradeSide } from './core/types.js';
export {
  AuthenticationError,
  InvalidArgumentError,
  NetworkError,
  NotSupportedError,
  OrderRefusedError,
  ProviderError,
  RateLimitError,
  TickwireError,
  type RefusalReason,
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
export { createProvider, hasProvider, PROVIDER_IDS, type ProviderId } from './providers/create.js';

export { defineProvider, type ProviderDefinition, type SourceCandle, type SourceCandleQuery } from './connect/define.js';
export { isTransient, pollingStream, type PollingStreamOptions } from './connect/poll.js';
export { registerProvider, registeredProviders, unregisterProvider, type ProviderFactory } from './connect/registry.js';
export { combineProviders, type CombineOptions, type SourceEvent } from './connect/combine.js';
export { compareCandles, type CandleComparison, type CompareOptions, type Divergence, type SourceComparison } from './connect/compare.js';
export { candleProblems, checkProvider, type CheckProviderOptions, type ProviderCheck, type ProviderReport } from './connect/check.js';
export { loadPlugin, usePlugin, type PluginRegistration, type TickwirePlugin } from './connect/plugin.js';

export { ago, nextPeriod, periodFloor, resolveTime, type Duration } from './series/time.js';
export { checkCandles, cleanCandles, type Gap, type SeriesReport } from './series/check.js';
export {
  defaultCacheDir,
  FileStore,
  MemoryStore,
  mergeRanges,
  missingRanges,
  type CandleStore,
  type SeriesKey,
  type StoredSeries,
} from './series/store.js';
export { loadCandles, type LoadCandlesOptions } from './series/load.js';
export { liveCandles, type LiveCandlesOptions } from './series/live.js';
export { watch, type WatchCondition, type WatchContext, type WatchEvent, type WatchOptions } from './watch/watch.js';
export { appendJsonl, postJson } from './watch/sinks.js';

export * from './indicators/index.js';
export {
  backtest,
  maxDrawdown,
  sharpe,
  type BacktestMetrics,
  type BacktestOptions,
  type BacktestResult,
  type BacktestFill,
  type BacktestRoundTrip,
  type EquityPoint,
  type Strategy,
  type StrategyContext,
} from './backtest/backtest.js';

export { assetName, parseVenueSymbol, sortFills, type Fill, type FillQuery, type VenueSymbolOptions } from './history/fill.js';
export type { ImportOptions } from './history/import/common.js';
export { binanceFills, binanceSignature, type BinanceFillsOptions } from './history/import/binance.js';
export { BINANCE_CONVERT_START, binanceConvertFills, type BinanceConvertFillsOptions } from './history/import/binance-convert.js';
export { coinbaseFills, coinbaseSignature, type CoinbaseFillsOptions } from './history/import/coinbase.js';
export { krakenFills, krakenSignature, type KrakenFillsOptions } from './history/import/kraken.js';
export { alpacaFills, type AlpacaFillsOptions } from './history/import/alpaca.js';
export { fillVenues, importFills, registerFillSource, unregisterFillSource, type FillSource, type ImportFillsOptions } from './history/import/index.js';
export { fillsFromCsv, fillsToCsv, parseAmount, parseCsv, type CsvImport, type CsvImportOptions, type CsvMapping } from './history/csv.js';
export {
  defaultFeeValue,
  roundTrips,
  type OpenPosition,
  type RoundTrip,
  type RoundTripOptions,
  type RoundTripResult,
  type TripFill,
} from './history/round-trips.js';
export {
  addContext,
  contextAt,
  excursions,
  loadTripContext,
  localTime,
  prepareSeries,
  type CandleSource,
  type ContextOptions,
  type LoadContextOptions,
  type MarketContext,
  type PreparedSeries,
  type TripContext,
  type TripWithContext,
} from './history/context.js';
export {
  bucket,
  chronologicalSplit,
  feature,
  groupBy,
  summarize,
  type GroupByOptions,
  type GroupKey,
  type GroupStats,
  type Split,
  type StatsOptions,
  type TradeStats,
} from './history/summary.js';

export {
  isOrderOpen,
  type Account,
  type Balance,
  type Broker,
  type BrokerQuote,
  type NormalizedOrder,
  type Order,
  type OrderQuery,
  type OrderRequest,
  type OrderSide,
  type OrderStatus,
  type OrderType,
  type Position,
  type TimeInForce,
} from './trade/types.js';
export { LIVE_HOSTS, SANDBOX_HOSTS, newClientOrderId } from './trade/common.js';
export { AlpacaLiveBroker, BinanceLiveBroker, IbkrLiveBroker } from './trade/live.js';
export { AlpacaPaperBroker, alpacaAccount, alpacaOrder, alpacaPosition, type AlpacaPaperOptions } from './trade/alpaca.js';
export { BinanceTestnetBroker, binanceOrder, type BinanceTestnetOptions } from './trade/binance.js';
export { BROKER_IDS, LIVE_BROKER_IDS, SANDBOX_BROKER_IDS, createBroker, type BrokerId } from './trade/index.js';
export {
  defaultStateDir,
  engageKillSwitch,
  guard,
  releaseKillSwitch,
  type GuardEvent,
  type GuardLimits,
  type GuardOptions,
  type GuardResult,
  type GuardedBroker,
  type OrderProposal,
} from './trade/guard.js';

// Interactive Brokers, through the user's own Client Portal Gateway.
export {
  IbkrGateway,
  IBKR_GATEWAY_URL,
  ibkrDate,
  pickFuture,
  parseInfo,
  type IbkrAccounts,
  type IbkrAuthStatus,
  type IbkrContract,
  type IbkrGatewayOptions,
  type IbkrSearchResult,
} from './ibkr/gateway.js';
export {
  IbkrProvider,
  IBKR_TIMEFRAMES,
  ibkrAvailability,
  ibkrBar,
  ibkrCandle,
  ibkrTime,
  parseSnapshot,
  snapshotNumber,
  type IbkrDataAvailability,
  type IbkrProviderOptions,
  type IbkrQuote,
} from './ibkr/provider.js';
export { IbkrPaperBroker, ibkrAccount, ibkrFill, ibkrOrder, ibkrOrderBody, ibkrOrderType, ibkrPosition, type IbkrPaperOptions } from './ibkr/broker.js';
export { isLoopback, loopbackFetch } from './core/local-fetch.js';
