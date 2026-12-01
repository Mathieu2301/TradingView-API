import { InvalidArgumentError } from '../core/errors.js';
import type { RoundTrip } from './round-trips.js';

/** Performance of a set of trips. Values are per trip `value` (default: `return`, comparable across instruments). */
export interface TradeStats {
  count: number;
  wins: number;
  losses: number;
  /** wins / count (break-even trips count as neither). */
  winRate: number;
  /** Mean value of winning and losing trips (avgLoss is negative). */
  avgWin: number;
  avgLoss: number;
  /** Mean value per trip: what one more trip of this kind is worth on average. */
  expectancy: number;
  /** Sum of gains / sum of losses (Infinity without losses, 0 without gains). */
  profitFactor: number;
  /** Sum of values. */
  total: number;
  /** Net P&L per quote currency (P&L in USDT and in EUR cannot be added). */
  pnlByQuote: Record<string, number>;
  avgDurationMs: number;
}

export interface StatsOptions<T extends RoundTrip = RoundTrip> {
  /** Value of a trip (default `t.return`; use `t.pnl` within a single quote currency). */
  value?: (trip: T) => number;
}

export function summarize<T extends RoundTrip>(trips: readonly T[], options: StatsOptions<T> = {}): TradeStats {
  const value = options.value ?? ((t: T) => t.return);
  let gains = 0;
  let losses = 0;
  let wins = 0;
  let lossCount = 0;
  let duration = 0;
  const pnlByQuote: Record<string, number> = {};
  for (const t of trips) {
    const v = value(t);
    if (v > 0) {
      gains += v;
      wins++;
    } else if (v < 0) {
      losses -= v;
      lossCount++;
    }
    duration += t.durationMs;
    pnlByQuote[t.instrument.quote] = (pnlByQuote[t.instrument.quote] ?? 0) + t.pnl;
  }
  const n = trips.length;
  return {
    count: n,
    wins,
    losses: lossCount,
    winRate: n ? wins / n : 0,
    avgWin: wins ? gains / wins : 0,
    avgLoss: lossCount ? -losses / lossCount : 0,
    expectancy: n ? (gains - losses) / n : 0,
    profitFactor: losses > 0 ? gains / losses : gains > 0 ? Infinity : 0,
    total: gains - losses,
    pnlByQuote,
    avgDurationMs: n ? duration / n : 0,
  };
}

export type GroupKey<T> = (trip: T) => string | number | boolean | undefined;

/** Read a feature by dotted path: `side`, `context.entry.hour`, `context.entry.trend`. */
export function feature(trip: object, path: string): unknown {
  let v: unknown = trip;
  for (const k of path.split('.')) v = v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined;
  return v;
}

export interface GroupStats extends TradeStats {
  group: string;
}

export interface GroupByOptions<T extends RoundTrip> extends StatsOptions<T> {
  /** Drop groups with fewer trips (default 1). Small groups are noise: prefer 20 or more before concluding. */
  minCount?: number;
}

/**
 * Stats per group: `groupBy(trips, 'context.entry.hour')`, `groupBy(trips, 'side')`,
 * `groupBy(trips, (t) => bucket(t.context.entry.rsi14, [30, 50, 70]))`. Trips whose key is undefined go to `"n/a"`.
 * Groups come back in natural order of their keys.
 */
export function groupBy<T extends RoundTrip>(trips: readonly T[], key: string | GroupKey<T>, options: GroupByOptions<T> = {}): GroupStats[] {
  const get: GroupKey<T> = typeof key === 'string' ? (t) => feature(t, key) as ReturnType<GroupKey<T>> : key;
  const groups = new Map<string, T[]>();
  for (const t of trips) {
    const k = get(t);
    const label = k === undefined || (typeof k === 'number' && !Number.isFinite(k)) ? 'n/a' : String(k);
    groups.set(label, [...(groups.get(label) ?? []), t]);
  }
  return [...groups.entries()]
    .filter(([, list]) => list.length >= (options.minCount ?? 1))
    .sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
    .map(([group, list]) => ({ group, ...summarize(list, options) }));
}

/**
 * Label of `value` among ascending `edges`: `bucket(42, [30, 50, 70])` → `"30-50"`, `bucket(10, [30])` → `"<30"`,
 * `bucket(80, [30, 70])` → `">=70"`. Undefined stays undefined.
 */
export function bucket(value: number | undefined, edges: readonly number[]): string | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  if (!edges.length) throw new InvalidArgumentError('bucket: give at least one edge');
  if (value < edges[0]!) return `<${edges[0]}`;
  for (let i = 1; i < edges.length; i++) if (value < edges[i]!) return `${edges[i - 1]}-${edges[i]}`;
  return `>=${edges[edges.length - 1]}`;
}

export interface Split<T> {
  /** Older trips, to form hypotheses on. */
  train: T[];
  /** Newer trips, held out to check them. */
  test: T[];
  /** Entry time of the first test trip. */
  cutoff: number;
}

/**
 * Chronological split by entry time (default: the last 30 % of trips are held out). Train trips still open at the
 * cutoff are dropped, so nothing in `train` overlaps the test period.
 */
export function chronologicalSplit<T extends RoundTrip>(trips: readonly T[], testFraction = 0.3): Split<T> {
  if (!(testFraction > 0 && testFraction < 1)) throw new InvalidArgumentError('testFraction must be between 0 and 1');
  const sorted = [...trips].sort((a, b) => a.entryTime - b.entryTime);
  const at = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * (1 - testFraction))));
  const cutoff = sorted[at]?.entryTime ?? 0;
  return {
    train: sorted.slice(0, at).filter((t) => t.exitTime < cutoff),
    test: sorted.slice(at),
    cutoff,
  };
}
