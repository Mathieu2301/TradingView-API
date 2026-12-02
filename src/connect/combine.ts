import { InvalidArgumentError, NotSupportedError, ProviderError, TickwireError } from '../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { CandleQuery, Provider, ProviderCapabilities, RequestOptions } from '../core/provider.js';
import type { StreamOptions, TickStream } from '../core/stream.js';
import type { Timeframe } from '../core/timeframe.js';
import type { Candle, Instrument, Quote, Trade } from '../core/types.js';

export interface SourceEvent {
  /** The provider that was tried. */
  provider: string;
  method: 'getCandles' | 'getQuote' | 'streamTrades' | 'streamCandles';
  instrument: Instrument;
  /** Set when this provider failed and the next one is tried. */
  error?: Error;
}

export interface CombineOptions {
  /** Id of the combined provider (default: `combined:` and the ids joined with `+`). Also its cache key. */
  id?: string;
  /** Providers tried in order, for every instrument without a route. */
  providers?: readonly Provider[];
  /** The provider(s) for an instrument, tried in order; `undefined` falls back to `providers`. */
  route?: (instrument: Instrument) => Provider | readonly Provider[] | undefined;
  /** Called on each attempt: which source served the data, and why the previous ones were skipped. */
  onSource?: (event: SourceEvent) => void;
}

const union = (lists: (readonly Timeframe[])[]): Timeframe[] => [...new Set(lists.flat())];

/** Errors after which the next source is tried: everything but a bad argument or an abort. */
function failsOver(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  return !(error instanceof InvalidArgumentError);
}

class CombinedProvider implements Provider {
  readonly id: string;
  readonly capabilities: ProviderCapabilities;

  constructor(private readonly options: CombineOptions) {
    const all = options.providers ?? [];
    if (!all.length && !options.route) throw new InvalidArgumentError('combineProviders: pass providers, a route, or both');
    this.id = options.id ?? `combined:${all.map((p) => p.id).join('+') || 'routed'}`;
    // Routed providers are only known per instrument: capabilities describe the default list.
    this.capabilities = {
      candleTimeframes: union(all.map((p) => p.capabilities.candleTimeframes)),
      streamTimeframes: union(all.map((p) => p.capabilities.streamTimeframes)),
      candlesFromTrades: all.some((p) => p.capabilities.candlesFromTrades),
    };
  }

  private chain(inst: Instrument): readonly Provider[] {
    const routed = this.options.route?.(inst);
    const list = routed === undefined ? (this.options.providers ?? []) : Array.isArray(routed) ? routed : [routed as Provider];
    if (!list.length) throw new NotSupportedError(`${this.id}: no provider for ${inst.symbol}`, { provider: this.id });
    return list;
  }

  private async first<T>(inst: Instrument, method: SourceEvent['method'], call: (p: Provider) => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    const errors: string[] = [];
    let last: unknown;
    for (const p of this.chain(inst)) {
      try {
        const value = await call(p);
        this.options.onSource?.({ provider: p.id, method, instrument: inst });
        return value;
      } catch (error) {
        if (!failsOver(error, signal)) throw error;
        last = error;
        errors.push(`${p.id}: ${(error as Error).message}`);
        this.options.onSource?.({ provider: p.id, method, instrument: inst, error: error as Error });
      }
    }
    if (errors.length === 1 && last instanceof TickwireError) throw last;
    throw new ProviderError(`${this.id}: every source failed (${errors.join('; ')})`, { provider: this.id, cause: last });
  }

  /** First provider of the chain, for the synchronous methods. */
  private pick(inst: Instrument, method: SourceEvent['method'], usable: (p: Provider) => boolean): Provider {
    const p = this.chain(inst).find(usable);
    if (!p) throw new NotSupportedError(`${this.id}: no source supports ${method} for ${inst.symbol}`, { provider: this.id });
    this.options.onSource?.({ provider: p.id, method, instrument: inst });
    return p;
  }

  nativeSymbol(input: InstrumentLike): string {
    return this.chain(toInstrument(input))[0]!.nativeSymbol(input);
  }

  getCandles(input: InstrumentLike, timeframe: Timeframe, query?: CandleQuery): Promise<Candle[]> {
    const inst = toInstrument(input);
    return this.first(inst, 'getCandles', (p) => p.getCandles(inst, timeframe, query), query?.signal);
  }

  getQuote(input: InstrumentLike, options?: RequestOptions): Promise<Quote> {
    const inst = toInstrument(input);
    return this.first(inst, 'getQuote', (p) => p.getQuote(inst, options), options?.signal);
  }

  /** Live feeds do not fail over once started: the first source able to serve one is used. */
  streamTrades(input: InstrumentLike, options?: StreamOptions): TickStream<Trade> {
    const inst = toInstrument(input);
    return this.pick(inst, 'streamTrades', (p) => p.capabilities.trades !== false).streamTrades(inst, options);
  }

  streamCandles(input: InstrumentLike, timeframe: Timeframe, options?: StreamOptions): TickStream<Candle> {
    const inst = toInstrument(input);
    return this.pick(inst, 'streamCandles', (p) => p.capabilities.streamTimeframes.includes(timeframe)).streamCandles(inst, timeframe, options);
  }
}

/**
 * Several sources behind one provider: a route per instrument (crypto from one venue, stocks from another) and
 * fallback to the next source when one fails (network, rate limit, unsupported timeframe, unknown symbol).
 * Prices are never mixed: each answer comes from a single source; use `onSource` to know which one.
 * Live feeds pick the first source able to serve them and do not switch afterwards.
 */
export function combineProviders(options: CombineOptions): Provider {
  return new CombinedProvider(options);
}
