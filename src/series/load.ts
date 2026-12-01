import { systemClock, type Clock } from '../core/clock.js';
import { InvalidArgumentError } from '../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { Provider } from '../core/provider.js';
import { parseTimeframe, type Timeframe } from '../core/timeframe.js';
import type { Candle } from '../core/types.js';
import type { TimeInput } from '../core/util.js';
import { cleanCandles } from './check.js';
import { missingRanges, type CandleStore, type SeriesKey } from './store.js';
import { nextPeriod, periodFloor, resolveTime, type Duration } from './time.js';

export interface LoadCandlesOptions {
  provider: Provider;
  instrument: InstrumentLike;
  timeframe: Timeframe;
  /** Start: a time, or a duration back from now (`7d`, `6mo`). */
  from: TimeInput | Duration;
  /** End (default: now). */
  to?: TimeInput | Duration;
  /** Keep closed candles here and only fetch what is missing. Without it, everything is fetched. */
  store?: CandleStore;
  /** Append the candle still forming, when the range reaches it (default false). */
  forming?: boolean;
  /** Called for each range actually requested from the provider. */
  onFetch?: (range: { from: number; to: number; candles: number }) => void;
  signal?: AbortSignal;
  clock?: Clock;
}

/** Periods requested per provider call: below the 50 000 limit of `getCandles`. */
const CHUNK_PERIODS = 10_000;

const locks = new Map<string, Promise<unknown>>();

async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const settled = run.catch(() => undefined);
  locks.set(key, settled);
  try {
    return await run;
  } finally {
    if (locks.get(key) === settled) locks.delete(key);
  }
}

/** Provider history for `[a, b]`, in chunks below the `getCandles` limit. */
async function fetchRange(options: LoadCandlesOptions, a: number, b: number): Promise<Candle[]> {
  const { provider, timeframe, signal } = options;
  const out: Candle[] = [];
  let cursor = a;
  while (cursor <= b) {
    signal?.throwIfAborted();
    let end = cursor;
    for (let i = 0; i < CHUNK_PERIODS && end <= b; i++) end = nextPeriod(end, timeframe);
    const chunkTo = Math.min(end - 1, b);
    const got = await provider.getCandles(options.instrument, timeframe, { from: cursor, to: chunkTo, limit: 50_000, ...(signal ? { signal } : {}) });
    const kept = got.filter((c) => c.time >= cursor && c.time <= chunkTo);
    options.onFetch?.({ from: cursor, to: chunkTo, candles: kept.length });
    out.push(...kept);
    cursor = chunkTo + 1;
  }
  return out;
}

/** Closed candles of `[from, closedTo]` from the store, fetching and storing the ranges it lacks. */
function cachedRange(options: LoadCandlesOptions, symbol: string, r: { from: number; closedTo: number; settled: number }): Promise<Candle[]> {
  const { provider, timeframe } = options;
  const store = options.store!;
  const key: SeriesKey = { provider: provider.id, symbol, timeframe };
  return withLock(`${provider.id}\u0000${symbol}\u0000${timeframe}`, async () => {
    const stored = await store.read(key);
    const fetched: Candle[] = [];
    const covered: [number, number][] = [];
    for (const [a, b] of missingRanges(stored.covered, r.from, r.closedTo)) {
      const got = await fetchRange(options, a, b);
      const firstOpen = got.find((c) => !c.closed);
      const final = got.filter((c) => c.closed && (!firstOpen || c.time < firstOpen.time));
      fetched.push(...final);
      // Recent periods may not be published yet: only trust them as fetched once a candle came back.
      const last = final[final.length - 1];
      const lastEnd = last ? nextPeriod(last.time, timeframe) - 1 : -Infinity;
      const end = Math.min(firstOpen ? firstOpen.time - 1 : b, Math.max(r.settled, lastEnd));
      if (end >= a) covered.push([a, end]);
    }
    if (fetched.length || covered.length) await store.append(key, fetched, covered);
    return cleanCandles([...stored.candles, ...fetched]).filter((c) => c.time >= r.from && c.time <= r.closedTo);
  });
}

/**
 * Closed candles over a range, ascending, without duplicates. With a `store`, closed candles are kept
 * and later calls only fetch the ranges never fetched before; a range the provider has no data for
 * (before listing, outside its history limit) is remembered as fetched too.
 */
export async function loadCandles(options: LoadCandlesOptions): Promise<Candle[]> {
  const { provider, timeframe, store, signal } = options;
  const clock = options.clock ?? systemClock;
  const inst = toInstrument(options.instrument);
  const now = clock.now();
  const from = periodFloor(resolveTime(options.from, now), timeframe);
  const to = options.to === undefined ? now : resolveTime(options.to, now);
  if (from > to) throw new InvalidArgumentError('loadCandles: `from` must be before `to`');
  /** Open time of the period still running: everything before it is final. */
  const running = periodFloor(now, timeframe);
  const closedTo = Math.min(to, running - 1);
  /** Before this time, a period with no candle is taken as final (no trades, market closed, before listing). */
  const settled = now - Math.max(2 * parseTimeframe(timeframe).ms, 20 * 60_000);

  const range = { from, closedTo, settled };
  let closed: Candle[] = [];
  if (from <= closedTo) {
    closed = store ? await cachedRange(options, inst.symbol, range) : (await fetchRange(options, from, closedTo)).filter((c) => c.closed);
  }

  if (options.forming && to >= running) {
    const latest = await provider.getCandles(inst, timeframe, { limit: 2, ...(signal ? { signal } : {}) });
    const open = latest.find((c) => !c.closed && c.time === running);
    if (open) closed = [...closed, open];
  }
  return cleanCandles(closed);
}
