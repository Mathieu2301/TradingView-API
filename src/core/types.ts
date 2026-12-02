/** Asset class of an instrument. */
export type AssetClass = 'crypto' | 'stock' | 'forex' | 'future';

/**
 * A tradable instrument, independent of any provider.
 *
 * Crypto and forex pairs are written `BASE/QUOTE` (`BTC/USD`, `EUR/USD` with `assetClass: 'forex'`), stocks by
 * their ticker (`AAPL`), futures by their root and contract month (`ES@2026-12`; `ES` alone is the source's
 * continuous or front contract).
 * Each provider translates this into its own native symbol; `native` overrides that translation.
 */
export interface Instrument {
  /** Canonical symbol: `BTC/USD`, `AAPL`, `ES@2026-12`. */
  readonly symbol: string;
  /** First currency of a pair, the ticker of a stock, the root of a future (`ES`). */
  readonly base: string;
  /** Quote currency. Stocks and futures default to `USD`. */
  readonly quote: string;
  readonly assetClass: AssetClass;
  /** Futures: contract month `YYYY-MM` (or expiry date `YYYY-MM-DD`). Unset for a continuous contract. */
  readonly expiry?: string;
  /** Provider-native symbol, used as is when set (for example `XBTUSD` on Kraken). */
  readonly native?: string;
}

/** OHLCV candle. `time` is the open time of the period, in milliseconds since the Unix epoch (UTC). */
export interface Candle {
  readonly time: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  /** Volume in base units (shares for stocks). */
  readonly volume: number;
  /** `false` while the period is still running (streamed or most recent candle). */
  readonly closed: boolean;
}

/** Best bid/ask snapshot, with the last traded price when the provider gives it. */
export interface Quote {
  readonly instrument: Instrument;
  /** Time of the snapshot in ms (provider time when available, otherwise local receive time). */
  readonly time: number;
  readonly bid: number;
  readonly ask: number;
  readonly bidSize: number;
  readonly askSize: number;
  readonly last?: number;
}

/** Side of the aggressor (taker) of a trade, when known. */
export type TradeSide = 'buy' | 'sell';

export interface Trade {
  readonly instrument: Instrument;
  readonly id: string;
  /** Execution time in ms since the Unix epoch. */
  readonly time: number;
  readonly price: number;
  readonly size: number;
  readonly side?: TradeSide;
}
