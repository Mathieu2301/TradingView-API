import { InvalidArgumentError } from '../core/errors.js';
import type { InstrumentLike } from '../core/instrument.js';
import type { Provider } from '../core/provider.js';
import type { Timeframe } from '../core/timeframe.js';
import type { Candle, Instrument } from '../core/types.js';
import { atr } from '../indicators/atr.js';
import { rsi } from '../indicators/rsi.js';
import { sma } from '../indicators/sma.js';
import { createProvider, hasProvider } from '../providers/create.js';
import { loadCandles } from '../series/load.js';
import type { CandleStore } from '../series/store.js';
import { nextPeriod, periodFloor } from '../series/time.js';
import type { RoundTrip } from './round-trips.js';

/**
 * The market as it was just before a fill, computed only from candles closed before the fill time.
 * Distances are fractions (0.02 = 2 %), measured from the fill price. Fields are undefined when there is not
 * enough history (200 closed candles for `sma200`).
 */
export interface MarketContext {
  time: number;
  /** Price of the fill. */
  price: number;
  /** Closed candles available before the fill. */
  bars: number;
  /** Close of the last closed candle. */
  close?: number;
  sma50?: number;
  sma200?: number;
  /** `up`: close > SMA 50 > SMA 200; `down`: close < SMA 50 < SMA 200; `mixed` otherwise. */
  trend?: 'up' | 'down' | 'mixed';
  /** close / SMA - 1. */
  closeVsSma50?: number;
  closeVsSma200?: number;
  /** Relative change of the SMA 50 over the last 10 candles. */
  sma50Slope?: number;
  rsi14?: number;
  /** ATR 14 / close. */
  atrPct?: number;
  /** Highest high and lowest low of the last `rangeBars` closed candles, and the fill price's distance to them. */
  rangeHigh?: number;
  rangeLow?: number;
  /** price / rangeHigh - 1 (≤ 0 below the high, > 0 for a breakout). */
  distToRangeHigh?: number;
  /** price / rangeLow - 1. */
  distToRangeLow?: number;
  /** High and low of the previous day (in `timeZone`), and the fill price's distance to them. */
  prevDayHigh?: number;
  prevDayLow?: number;
  distToPrevDayHigh?: number;
  distToPrevDayLow?: number;
  /** Volume of the last closed candle / its average over `volumeBars` candles. */
  volumeRatio?: number;
  /** Hour (0-23) and weekday (0 = Sunday) of the fill in `timeZone` (UTC by default). */
  hour: number;
  weekday: number;
  hourUtc: number;
  weekdayUtc: number;
}

export interface ContextOptions {
  /** Candle timeframe the features are computed on (default `1h`). */
  timeframe?: Timeframe;
  /** IANA zone for `hour`, `weekday` and day boundaries (`America/New_York`). Default UTC. */
  timeZone?: string;
  /** Candles for the recent high and low (default 20). */
  rangeBars?: number;
  /** Candles for the average volume (default 20). */
  volumeBars?: number;
}

/** Context of a trip: market before entry and before exit, plus excursions during the trip. */
export interface TripContext {
  entry: MarketContext;
  exit: MarketContext;
  /**
   * Maximum adverse and favourable excursions during the trip, as positive fractions of the entry price, from the
   * highs and lows of the candles from entry to exit (so at the candle's resolution). These describe the outcome:
   * never use them as entry features.
   */
  mae?: number;
  mfe?: number;
}

export type TripWithContext = RoundTrip & { context: TripContext };

/** Indicators computed once per series, then read at any index. */
export interface PreparedSeries {
  candles: readonly Candle[];
  timeframe: Timeframe;
  sma50: (number | undefined)[];
  sma200: (number | undefined)[];
  rsi14: (number | undefined)[];
  atr14: (number | undefined)[];
}

export function prepareSeries(candles: readonly Candle[], timeframe: Timeframe): PreparedSeries {
  const closed = candles.filter((c) => c.closed);
  const closes = closed.map((c) => c.close);
  return { candles: closed, timeframe, sma50: sma(closes, 50), sma200: sma(closes, 200), rsi14: rsi(closes, 14), atr14: atr(closed, 14) };
}

/** Index of the last candle closed at or before `time` (-1 if none). */
function lastClosedIndex(s: PreparedSeries, time: number): number {
  let lo = 0;
  let hi = s.candles.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (nextPeriod(s.candles[mid]!.time, s.timeframe) <= time) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Local date (YYYY-MM-DD), hour and weekday of `time` in `timeZone`. */
export function localTime(time: number, timeZone?: string): { day: string; hour: number; weekday: number } {
  if (!timeZone || timeZone === 'UTC') {
    const d = new Date(time);
    return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours(), weekday: d.getUTCDay() };
  }
  let f = formatters.get(timeZone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' });
    } catch {
      throw new InvalidArgumentError(`Unknown time zone "${timeZone}"`);
    }
    formatters.set(timeZone, f);
  }
  const p = Object.fromEntries(f.formatToParts(time).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24, weekday: WEEKDAYS.indexOf(p.weekday ?? '') };
}

const rel = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined || b === 0 ? undefined : a / b - 1);

function prevDay(s: PreparedSeries, i: number, time: number, timeZone?: string): { high: number; low: number } | undefined {
  const today = localTime(time, timeZone).day;
  let key: string | undefined;
  let high = -Infinity;
  let low = Infinity;
  for (let j = i; j >= 0; j--) {
    const c = s.candles[j]!;
    // A daily candle is labelled by its open time; for intraday candles the day of the open is the day.
    const k = localTime(c.time, timeZone).day;
    if (k === today) continue;
    if (key === undefined) key = k;
    if (k !== key) break;
    high = Math.max(high, c.high);
    low = Math.min(low, c.low);
  }
  return key === undefined ? undefined : { high, low };
}

function window(s: PreparedSeries, i: number, n: number): readonly Candle[] {
  return i + 1 >= n ? s.candles.slice(i + 1 - n, i + 1) : [];
}

function trendOf(close: number, a: number | undefined, b: number | undefined): MarketContext['trend'] {
  if (a === undefined || b === undefined) return undefined;
  if (close > a && a > b) return 'up';
  if (close < a && a < b) return 'down';
  return 'mixed';
}

function rangeFeatures(s: PreparedSeries, i: number, price: number, n: number): Partial<MarketContext> {
  const w = window(s, i, n);
  if (!w.length) return {};
  const rangeHigh = Math.max(...w.map((c) => c.high));
  const rangeLow = Math.min(...w.map((c) => c.low));
  return { rangeHigh, rangeLow, distToRangeHigh: price / rangeHigh - 1, distToRangeLow: price / rangeLow - 1 };
}

function volumeFeature(s: PreparedSeries, i: number, n: number): Partial<MarketContext> {
  const w = window(s, i, n);
  const avg = w.reduce((a, c) => a + c.volume, 0) / (w.length || 1);
  return w.length && avg > 0 ? { volumeRatio: s.candles[i]!.volume / avg } : {};
}

function trendFeatures(s: PreparedSeries, i: number, close: number): Partial<MarketContext> {
  const sma50 = s.sma50[i];
  const sma200 = s.sma200[i];
  const before = i >= 10 ? s.sma50[i - 10] : undefined;
  const out: Partial<MarketContext> = {};
  if (sma50 !== undefined) Object.assign(out, { sma50, closeVsSma50: close / sma50 - 1 });
  if (sma200 !== undefined) Object.assign(out, { sma200, closeVsSma200: close / sma200 - 1 });
  const slope = rel(sma50, before);
  if (slope !== undefined) out.sma50Slope = slope;
  const trend = trendOf(close, sma50, sma200);
  if (trend) out.trend = trend;
  return out;
}

/** Market context at `time` for a fill at `price`, from candles closed strictly before `time`. */
export function contextAt(series: PreparedSeries, time: number, price: number, options: ContextOptions = {}): MarketContext {
  const local = localTime(time, options.timeZone);
  const utc = localTime(time);
  const i = lastClosedIndex(series, time);
  const base: MarketContext = { time, price, bars: i + 1, hour: local.hour, weekday: local.weekday, hourUtc: utc.hour, weekdayUtc: utc.weekday };
  if (i < 0) return base;
  const close = series.candles[i]!.close;
  const atr14 = series.atr14[i];
  const rsi14 = series.rsi14[i];
  const pd = prevDay(series, i, time, options.timeZone);
  return {
    ...base,
    close,
    ...trendFeatures(series, i, close),
    ...(rsi14 !== undefined ? { rsi14 } : {}),
    ...(atr14 !== undefined ? { atrPct: atr14 / close } : {}),
    ...rangeFeatures(series, i, price, options.rangeBars ?? 20),
    ...(pd ? { prevDayHigh: pd.high, prevDayLow: pd.low, distToPrevDayHigh: price / pd.high - 1, distToPrevDayLow: price / pd.low - 1 } : {}),
    ...volumeFeature(series, i, options.volumeBars ?? 20),
  };
}

/** MAE and MFE of a trip from the candles that overlap it. */
export function excursions(series: PreparedSeries, trip: Pick<RoundTrip, 'side' | 'entryTime' | 'exitTime' | 'entryPrice'>): { mae?: number; mfe?: number } {
  let high = -Infinity;
  let low = Infinity;
  for (let j = Math.max(0, lastClosedIndex(series, trip.entryTime)); j < series.candles.length; j++) {
    const c = series.candles[j]!;
    if (c.time > trip.exitTime) break;
    if (nextPeriod(c.time, series.timeframe) <= trip.entryTime) continue;
    high = Math.max(high, c.high);
    low = Math.min(low, c.low);
  }
  if (high === -Infinity) return {};
  const up = Math.max(0, high / trip.entryPrice - 1);
  const down = Math.max(0, 1 - low / trip.entryPrice);
  return trip.side === 'long' ? { mae: down, mfe: up } : { mae: up, mfe: down };
}

/** Add the market context of entry and exit to each trip, from candles already loaded (one series per instrument symbol). */
export function addContext(
  trips: readonly RoundTrip[],
  candles: ReadonlyMap<string, readonly Candle[]> | Record<string, readonly Candle[]>,
  options: ContextOptions = {},
): TripWithContext[] {
  const timeframe = options.timeframe ?? '1h';
  const get = (symbol: string) => (candles instanceof Map ? candles.get(symbol) : (candles as Record<string, readonly Candle[]>)[symbol]);
  const prepared = new Map<string, PreparedSeries>();
  return trips.map((trip) => {
    let s = prepared.get(trip.instrument.symbol);
    if (!s) {
      s = prepareSeries(get(trip.instrument.symbol) ?? [], timeframe);
      prepared.set(trip.instrument.symbol, s);
    }
    const lastExit = trip.exits[trip.exits.length - 1]!;
    return {
      ...trip,
      context: {
        entry: contextAt(s, trip.entryTime, trip.entries[0]!.price, options),
        exit: contextAt(s, trip.exitTime, lastExit.price, options),
        ...excursions(s, trip),
      },
    };
  });
}

export interface LoadContextOptions extends ContextOptions {
  /**
   * Where candles come from. Default: the trip's own venue (`binance`, `coinbase`, `kraken`, `alpaca`, or an id added with `registerProvider`).
   * Pass a provider, or a function, for trips imported from a CSV file or another venue. The function may also
   * return another instrument: Kraken only serves its latest 720 candles, so older Kraken trips can read
   * `{ provider: new CoinbaseProvider(), instrument: 'BTC/USD' }`.
   */
  provider?: Provider | ((instrument: Instrument, venue: string) => Provider | CandleSource);
  /** Cache for the candles (recommended: a `FileStore`, so the next analysis is instant). */
  store?: CandleStore;
  /** Candles loaded before the first entry, for the indicators (default 250). */
  warmupBars?: number;
  signal?: AbortSignal;
}

/** A provider and the instrument to read on it. */
export interface CandleSource {
  provider: Provider;
  instrument: InstrumentLike;
}

function sourceFor(options: LoadContextOptions, trip: RoundTrip, cache: Map<string, Provider>): CandleSource {
  const p = options.provider;
  if (p && typeof p !== 'function') return { provider: p, instrument: trip.instrument };
  if (p) {
    const got = p(trip.instrument, trip.provider);
    return 'getCandles' in got ? { provider: got, instrument: trip.instrument } : got;
  }
  // Paper and testnet fills (`alpaca-paper`, `binance-testnet`) read the venue's market data.
  const venue = trip.provider.replace(/-(paper|testnet)$/, '');
  if (!hasProvider(venue)) {
    throw new InvalidArgumentError(`No candles provider for trips from "${trip.provider}": pass options.provider`);
  }
  let made = cache.get(venue);
  if (!made) cache.set(venue, (made = createProvider(venue)));
  return { provider: made, instrument: trip.instrument };
}

/**
 * Load the candles each instrument needs (cached through `store`), then add the market context to every trip.
 * One `loadCandles` call per instrument, from `warmupBars` candles before its first entry to its last exit.
 */
export async function loadTripContext(trips: readonly RoundTrip[], options: LoadContextOptions = {}): Promise<TripWithContext[]> {
  const timeframe = options.timeframe ?? '1h';
  const groups = new Map<string, RoundTrip[]>();
  for (const t of trips) groups.set(t.instrument.symbol, [...(groups.get(t.instrument.symbol) ?? []), t]);
  const providers = new Map<string, Provider>();
  const candles = new Map<string, Candle[]>();
  for (const [symbol, list] of groups) {
    const first = Math.min(...list.map((t) => t.entryTime));
    const last = Math.max(...list.map((t) => t.exitTime));
    let from = periodFloor(first, timeframe);
    for (let k = 0; k < (options.warmupBars ?? 250); k++) from = periodFloor(from - 1, timeframe);
    const source = sourceFor(options, list[0]!, providers);
    candles.set(
      symbol,
      await loadCandles({
        provider: source.provider,
        instrument: source.instrument,
        timeframe,
        // At least two days back, so the previous day's range exists for the first trip.
        from: Math.min(from, first - 2 * 86_400_000),
        to: last,
        ...(options.store ? { store: options.store } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      }),
    );
  }
  return addContext(trips, candles, options);
}
