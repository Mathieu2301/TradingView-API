import { InvalidArgumentError } from '../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { Provider } from '../core/provider.js';
import type { Timeframe } from '../core/timeframe.js';
import type { Candle } from '../core/types.js';
import type { TimeInput } from '../core/util.js';
import type { CandleSource } from '../history/context.js';
import { resolveTime, type Duration } from '../series/time.js';

export interface CompareOptions {
  /** Start: a time or a duration back from now (default `7d`). */
  from?: TimeInput | Duration;
  to?: TimeInput | Duration;
  /** Relative close difference above which a candle counts as divergent, in percent (default 0.5). */
  tolerancePct?: number;
  /** Divergent candles listed per source, largest first (default 10). */
  maxListed?: number;
  signal?: AbortSignal;
}

export interface Divergence {
  time: number;
  referenceClose: number;
  close: number;
  /** (close - referenceClose) / referenceClose, in percent. */
  diffPct: number;
}

export interface SourceComparison {
  provider: string;
  symbol: string;
  /** Closed candles returned in the range. */
  candles: number;
  /** Periods the reference has and this source lacks, and the reverse. */
  missing: number;
  extra: number;
  /** On the periods both have. */
  common: number;
  meanAbsDiffPct: number;
  maxAbsDiffPct: number;
  /** Periods whose close differs by more than the tolerance. */
  divergent: number;
  /** The largest divergences. */
  worst: Divergence[];
  /** Volumes summed over the common periods, divided by the reference's: venues trade different amounts. */
  volumeRatio: number | null;
}

export interface CandleComparison {
  timeframe: Timeframe;
  from: number;
  to: number;
  tolerancePct: number;
  reference: { provider: string; symbol: string; candles: number };
  sources: SourceComparison[];
}

type Input = Provider | CandleSource;

function asSource(input: Input, inst: InstrumentLike): CandleSource {
  return 'getCandles' in input ? { provider: input, instrument: inst } : input;
}

function compareTo(ref: Map<number, Candle>, source: CandleSource, candles: Candle[], tolerancePct: number, maxListed: number): SourceComparison {
  const own = new Map(candles.map((c) => [c.time, c]));
  const diffs: Divergence[] = [];
  let refVolume = 0;
  let volume = 0;
  for (const [time, r] of ref) {
    const c = own.get(time);
    if (!c) continue;
    diffs.push({ time, referenceClose: r.close, close: c.close, diffPct: r.close === 0 ? 0 : ((c.close - r.close) / r.close) * 100 });
    refVolume += r.volume;
    volume += c.volume;
  }
  const abs = diffs.map((d) => Math.abs(d.diffPct));
  const divergent = diffs.filter((d) => Math.abs(d.diffPct) > tolerancePct);
  return {
    provider: source.provider.id,
    symbol: toInstrument(source.instrument).symbol,
    candles: candles.length,
    missing: ref.size - diffs.length,
    extra: candles.length - diffs.length,
    common: diffs.length,
    meanAbsDiffPct: abs.length ? abs.reduce((a, b) => a + b, 0) / abs.length : 0,
    maxAbsDiffPct: abs.length ? Math.max(...abs) : 0,
    divergent: divergent.length,
    worst: divergent.sort((a, b) => Math.abs(b.diffPct) - Math.abs(a.diffPct)).slice(0, maxListed),
    volumeRatio: refVolume > 0 ? volume / refVolume : null,
  };
}

/**
 * Compare the closed candles of several sources over one range, against the first one: missing periods, close
 * differences, volume. Check a new source before trusting it, or see how far two venues drift apart.
 * Each entry is a provider (same instrument) or `{ provider, instrument }` for a venue that names it differently.
 */
export async function compareCandles(sources: readonly Input[], instrument: InstrumentLike, timeframe: Timeframe, options: CompareOptions = {}): Promise<CandleComparison> {
  if (sources.length < 2) throw new InvalidArgumentError('compareCandles: pass at least two sources');
  const now = Date.now();
  const from = resolveTime(options.from ?? '7d', now);
  const to = options.to === undefined ? now : resolveTime(options.to, now);
  const tolerancePct = options.tolerancePct ?? 0.5;
  const list = sources.map((s) => asSource(s, instrument));
  const series = await Promise.all(
    list.map(async (s) =>
      (await s.provider.getCandles(s.instrument, timeframe, { from, to, limit: 50_000, ...(options.signal ? { signal: options.signal } : {}) })).filter((c) => c.closed),
    ),
  );
  const ref = new Map(series[0]!.map((c) => [c.time, c]));
  return {
    timeframe,
    from,
    to,
    tolerancePct,
    reference: { provider: list[0]!.provider.id, symbol: toInstrument(list[0]!.instrument).symbol, candles: ref.size },
    sources: list.slice(1).map((s, i) => compareTo(ref, s, series[i + 1]!, tolerancePct, options.maxListed ?? 10)),
  };
}
