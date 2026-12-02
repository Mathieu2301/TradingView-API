import { systemClock, type Clock } from '../core/clock.js';
import { InvalidArgumentError, NotSupportedError, ProviderError, TickwireError } from '../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { CandleQuery, Provider, ProviderCapabilities, RequestOptions } from '../core/provider.js';
import type { StreamOptions, TickStream } from '../core/stream.js';
import { parseTimeframe, type Timeframe } from '../core/timeframe.js';
import type { Candle, Instrument, Quote, Trade } from '../core/types.js';
import { resolveQuery } from '../providers/paging.js';
import { nextPeriod } from '../series/time.js';
import { pollingStream } from './poll.js';

/** A candle as a source returns it: `closed` may be left out, it is then deduced from the clock. */
export type SourceCandle = Omit<Candle, 'closed'> & { closed?: boolean };

/** The query handed to a source: `to` and `limit` are always set, times are ms. */
export interface SourceCandleQuery {
  /** Oldest open time wanted. When set, the first `limit` candles from it are kept; otherwise the last `limit` up to `to`. */
  from?: number;
  to: number;
  limit: number;
  signal?: AbortSignal;
}

/**
 * What a custom data source must provide. Only `id`, `timeframes` and `getCandles` are required: the rest of
 * the `Provider` interface is filled in by `defineProvider`.
 */
export interface ProviderDefinition {
  /** Stable id, used in cache keys and error messages: `my-broker`. */
  id: string;
  /** Timeframes `getCandles` accepts. */
  timeframes: readonly Timeframe[];
  /**
   * Candles of the query's range, any order. Returning more than asked is fine: candles are sorted, de-duplicated,
   * trimmed to `[from, to]` and to `limit` afterwards. Fetch all the pages the range needs.
   */
  getCandles(instrument: Instrument, timeframe: Timeframe, query: SourceCandleQuery): Promise<readonly SourceCandle[]>;
  /** Native symbol for an instrument (default: the canonical symbol, or `instrument.native` when set). */
  nativeSymbol?(instrument: Instrument): string;
  getQuote?(instrument: Instrument, options: RequestOptions): Promise<Quote>;
  streamTrades?(instrument: Instrument, options: StreamOptions): TickStream<Trade>;
  /** Live candles. Without it, the latest candles are polled (see `pollMs`). */
  streamCandles?(instrument: Instrument, timeframe: Timeframe, options: StreamOptions): TickStream<Candle>;
  /** Timeframes `streamCandles` accepts (default: `timeframes`). */
  streamTimeframes?: readonly Timeframe[];
  /** Poll interval of the deduced live feed, in ms (default: a sixth of the timeframe, between 5 s and 60 s). */
  pollMs?: number | ((timeframe: Timeframe) => number);
  /** Set when the source only serves the latest N candles. */
  maxHistoryCandles?: number;
  clock?: Clock;
}

function defaultPollMs(timeframe: Timeframe): number {
  return Math.min(60_000, Math.max(5_000, Math.round(parseTimeframe(timeframe).ms / 6)));
}

/** Errors thrown by a source keep their type when they are tickwire errors, and become a `ProviderError` otherwise. */
function wrap(id: string, error: unknown): Error {
  if (error instanceof TickwireError) return error;
  if (error instanceof Error && error.name === 'AbortError') return error;
  const message = error instanceof Error ? error.message : String(error);
  return new ProviderError(`${id}: ${message}`, { provider: id, cause: error });
}

function checkCandle(id: string, c: SourceCandle): void {
  const fields = [c.time, c.open, c.high, c.low, c.close, c.volume];
  if (!fields.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    throw new ProviderError(`${id}: candle with a missing or non-numeric field: ${JSON.stringify(c)}`, { provider: id });
  }
}

/** Sort, de-duplicate, trim to the query and set `closed`. */
export function finishCandles(id: string, raw: readonly SourceCandle[], timeframe: Timeframe, q: SourceCandleQuery, now: number): Candle[] {
  const byTime = new Map<number, SourceCandle>();
  for (const c of raw) {
    checkCandle(id, c);
    if (c.time <= q.to && (q.from === undefined || c.time >= q.from)) byTime.set(c.time, c);
  }
  const sorted = [...byTime.values()].sort((a, b) => a.time - b.time);
  const kept = q.from === undefined ? sorted.slice(Math.max(0, sorted.length - q.limit)) : sorted.slice(0, q.limit);
  return kept.map((c) => ({ ...c, closed: c.closed ?? nextPeriod(c.time, timeframe) <= now }));
}

/**
 * Live candles from repeated history requests: each poll reads the latest candles and emits those that are new
 * or changed. Every closed candle is emitted once; the forming one on each change.
 */
function polledCandles(provider: Provider, inst: Instrument, timeframe: Timeframe, options: StreamOptions & { intervalMs: number; clock: Clock }): TickStream<Candle> {
  const last = new Map<number, string>();
  let closedUpTo = -Infinity;
  return pollingStream(
    async (signal) => {
      const candles = await provider.getCandles(inst, timeframe, { to: options.clock.now(), limit: 3, signal });
      const out: Candle[] = [];
      for (const c of candles) {
        if (c.time <= closedUpTo) continue;
        const key = `${c.open},${c.high},${c.low},${c.close},${c.volume},${c.closed}`;
        if (last.get(c.time) === key) continue;
        last.set(c.time, key);
        out.push(c);
        if (c.closed) closedUpTo = c.time;
      }
      for (const time of last.keys()) if (time <= closedUpTo) last.delete(time);
      return out;
    },
    { ...options, intervalMs: options.intervalMs },
  );
}

class DefinedProvider implements Provider {
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
  private readonly clock: Clock;

  constructor(private readonly def: ProviderDefinition) {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(def.id)) throw new InvalidArgumentError(`Invalid provider id "${def.id}" (lowercase letters, digits, . _ -)`);
    if (!def.timeframes.length) throw new InvalidArgumentError(`${def.id}: timeframes is empty`);
    for (const tf of def.timeframes) parseTimeframe(tf);
    this.id = def.id;
    this.clock = def.clock ?? systemClock;
    this.capabilities = {
      candleTimeframes: [...def.timeframes],
      streamTimeframes: [...(def.streamTimeframes ?? def.timeframes)],
      candlesFromTrades: false,
      quotes: def.getQuote !== undefined,
      trades: def.streamTrades !== undefined,
      polledCandles: def.streamCandles === undefined,
      ...(def.maxHistoryCandles !== undefined ? { maxHistoryCandles: def.maxHistoryCandles } : {}),
    };
  }

  nativeSymbol(input: InstrumentLike): string {
    const inst = toInstrument(input);
    return this.def.nativeSymbol ? this.def.nativeSymbol(inst) : (inst.native ?? inst.symbol);
  }

  private supports(timeframe: Timeframe, list: readonly Timeframe[]): void {
    if (!list.includes(timeframe)) {
      throw new NotSupportedError(`${this.id}: timeframe ${timeframe} not supported (expected ${list.join(', ')})`, { provider: this.id });
    }
  }

  async getCandles(input: InstrumentLike, timeframe: Timeframe, query: CandleQuery = {}): Promise<Candle[]> {
    this.supports(timeframe, this.capabilities.candleTimeframes);
    const now = this.clock.now();
    const q: SourceCandleQuery = { ...resolveQuery(query, now), ...(query.signal ? { signal: query.signal } : {}) };
    let raw: readonly SourceCandle[];
    try {
      raw = await this.def.getCandles(toInstrument(input), timeframe, q);
    } catch (error) {
      throw wrap(this.id, error);
    }
    if (!Array.isArray(raw)) throw new ProviderError(`${this.id}: getCandles must return an array`, { provider: this.id });
    return finishCandles(this.id, raw, timeframe, q, now);
  }

  async getQuote(input: InstrumentLike, options: RequestOptions = {}): Promise<Quote> {
    if (!this.def.getQuote) throw new NotSupportedError(`${this.id}: quotes not supported`, { provider: this.id });
    try {
      return await this.def.getQuote(toInstrument(input), options);
    } catch (error) {
      throw wrap(this.id, error);
    }
  }

  streamTrades(input: InstrumentLike, options: StreamOptions = {}): TickStream<Trade> {
    if (!this.def.streamTrades) throw new NotSupportedError(`${this.id}: live trades not supported`, { provider: this.id });
    return this.def.streamTrades(toInstrument(input), options);
  }

  streamCandles(input: InstrumentLike, timeframe: Timeframe, options: StreamOptions = {}): TickStream<Candle> {
    this.supports(timeframe, this.capabilities.streamTimeframes);
    const inst = toInstrument(input);
    if (this.def.streamCandles) return this.def.streamCandles(inst, timeframe, options);
    const poll = this.def.pollMs;
    const intervalMs = typeof poll === 'function' ? poll(timeframe) : (poll ?? defaultPollMs(timeframe));
    return polledCandles(this, inst, timeframe, { ...options, intervalMs, clock: this.clock });
  }
}

/**
 * Turn a custom data source into a full `Provider`: give it candles, and caching, gap checks, `liveCandles`,
 * `watch`, backtests and trade context all work with it. Without `streamCandles`, live candles come from polling.
 *
 * ```ts
 * const mine = defineProvider({
 *   id: 'my-feed',
 *   timeframes: ['1m', '1h', '1d'],
 *   async getCandles(instrument, timeframe, { from, to, limit }) {
 *     const rows = await myApi.bars(instrument.symbol, timeframe, from, to);
 *     return rows.map((r) => ({ time: r.t, open: r.o, high: r.h, low: r.l, close: r.c, volume: r.v }));
 *   },
 * });
 * ```
 */
export function defineProvider(definition: ProviderDefinition): Provider {
  return new DefinedProvider(definition);
}
