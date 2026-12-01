import type { Timeframe } from '../core/timeframe.js';
import type { Candle } from '../core/types.js';
import { nextPeriod } from './time.js';

export interface Gap {
  /** Open time of the first missing period. */
  from: number;
  /** Open time of the last missing period. */
  to: number;
  /** Number of missing periods. */
  missing: number;
}

export interface SeriesReport {
  count: number;
  first?: number;
  last?: number;
  /** Periods with no candle between two candles. Normal for stocks outside market hours and for illiquid pairs. */
  gaps: Gap[];
  /** Open times present more than once. */
  duplicates: number[];
  /** `true` when the candles were not in ascending time order. */
  unordered: boolean;
  /** Candles that are not aligned on the timeframe grid (open time not reached by stepping from the first). */
  misaligned: number[];
  /** Candles still forming (`closed: false`) anywhere but last. */
  formingInside: number[];
}

const MAX_GAP_STEPS = 1_000_000;

/** Inspect a candle series for gaps, duplicates, ordering and alignment problems. */
export function checkCandles(candles: readonly Candle[], timeframe: Timeframe): SeriesReport {
  const seen = new Set<number>();
  const duplicates = new Set<number>();
  let unordered = false;
  const formingInside: number[] = [];
  candles.forEach((c, i) => {
    if (seen.has(c.time)) duplicates.add(c.time);
    seen.add(c.time);
    if (i > 0 && c.time < candles[i - 1]!.time) unordered = true;
    if (!c.closed && i < candles.length - 1) formingInside.push(c.time);
  });

  const times = [...seen].sort((a, b) => a - b);
  const gaps: Gap[] = [];
  const misaligned: number[] = [];
  for (let i = 1; i < times.length; i++) {
    const prev = times[i - 1]!;
    const cur = times[i]!;
    let t = nextPeriod(prev, timeframe);
    let missing = 0;
    let first = t;
    let last = t;
    while (t < cur && missing < MAX_GAP_STEPS) {
      if (missing === 0) first = t;
      last = t;
      missing++;
      t = nextPeriod(t, timeframe);
    }
    if (t !== cur) misaligned.push(cur);
    if (missing > 0) gaps.push({ from: first, to: last, missing });
  }

  return {
    count: candles.length,
    ...(times.length ? { first: times[0]!, last: times[times.length - 1]! } : {}),
    gaps,
    duplicates: [...duplicates].sort((a, b) => a - b),
    unordered,
    misaligned,
    formingInside,
  };
}

/**
 * Sort ascending and keep one candle per open time: a closed candle wins over a forming one,
 * otherwise the last one seen wins. Gaps cannot be invented; refetch them (see `loadCandles`).
 */
export function cleanCandles(candles: Iterable<Candle>): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const c of candles) {
    const prev = byTime.get(c.time);
    if (prev && prev.closed && !c.closed) continue;
    byTime.set(c.time, c);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}
