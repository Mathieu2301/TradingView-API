import { systemClock, type Clock } from '../core/clock.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { Provider } from '../core/provider.js';
import type { StreamOptions, TickStream } from '../core/stream.js';
import type { Timeframe } from '../core/timeframe.js';
import type { Candle } from '../core/types.js';
import type { TimeInput } from '../core/util.js';
import { loadCandles } from './load.js';
import type { CandleStore, SeriesKey } from './store.js';
import { nextPeriod, periodFloor, resolveTime, type Duration } from './time.js';

export interface LiveCandlesOptions extends Omit<StreamOptions, 'signal'> {
  provider: Provider;
  instrument: InstrumentLike;
  timeframe: Timeframe;
  /** History to emit before going live: a number of candles (default 200), a duration (`3d`) or a start time. */
  history?: TimeInput | Duration | number;
  /** Cache for the history and for every candle that closes while live. */
  store?: CandleStore;
  /** Called once the history has been emitted, before the first live candle. */
  onHistoryEnd?: (count: number) => void;
  signal?: AbortSignal;
  clock?: Clock;
}

/**
 * One continuous candle series: closed history first, then live updates, with no gap and no overlap at the seam.
 *
 * - Every closed candle is emitted once, in ascending order (`closed: true`).
 * - Forming candles (`closed: false`) are emitted on each update, between the closed ones.
 * - When the live feed skips periods (reconnection, missed close), they are fetched from the provider's
 *   history API and emitted before going on. Periods the provider has no candle for stay absent.
 */
export function liveCandles(options: LiveCandlesOptions): TickStream<Candle> {
  const { provider, timeframe, store } = options;
  const clock = options.clock ?? systemClock;
  const inst = toInstrument(options.instrument);
  const controller = new AbortController();
  const onAbort = () => close();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const signal = controller.signal;

  const { provider: _p, instrument: _i, timeframe: _t, history: _h, store: _s, signal: _sig, clock: _c, onHistoryEnd, ...streamOptions } = options;
  const live = provider.streamCandles(inst, timeframe, { ...streamOptions, signal });
  const key: SeriesKey = { provider: provider.id, symbol: inst.symbol, timeframe };
  let finished = false;

  const historyFrom = (now: number): number => {
    const h = options.history ?? 200;
    if (typeof h === 'number' && h < 1e9) {
      let t = periodFloor(now, timeframe);
      for (let i = 0; i < h; i++) t = periodFloor(t - 1, timeframe);
      return t;
    }
    return resolveTime(h, now);
  };

  async function* run(): AsyncGenerator<Candle> {
    const iterator = live[Symbol.asyncIterator]();
    // The feed is already connecting while the history loads; its first messages are buffered.
    const history = await loadCandles({
      provider,
      instrument: inst,
      timeframe,
      from: historyFrom(clock.now()),
      clock,
      signal,
      ...(store ? { store } : {}),
    });
    let lastClosed: number | undefined;
    for (const c of history) {
      yield c;
      lastClosed = c.time;
    }
    onHistoryEnd?.(history.length);

    const fill = async function* (until: number): AsyncGenerator<Candle> {
      if (lastClosed === undefined) return;
      const from = nextPeriod(lastClosed, timeframe);
      if (from >= until) return;
      const missing = await provider.getCandles(inst, timeframe, { from, to: until - 1, limit: 50_000, signal });
      const closed = missing.filter((c) => c.closed && c.time >= from && c.time < until);
      if (store && closed.length) await store.append(key, closed, [[from, until - 1]]);
      for (const c of closed) {
        yield c;
        lastClosed = c.time;
      }
    };

    while (!finished) {
      const { value: c, done } = await iterator.next();
      if (done) return;
      if (lastClosed !== undefined && c.time <= lastClosed) continue;
      yield* fill(c.time);
      if (c.closed) {
        if (store) await store.append(key, [c], [[c.time, nextPeriod(c.time, timeframe) - 1]]);
        lastClosed = c.time;
      }
      yield c;
    }
  }

  const gen = run();
  const close = () => {
    if (finished) return;
    finished = true;
    options.signal?.removeEventListener('abort', onAbort);
    controller.abort();
    live.close();
  };

  if (options.signal?.aborted) close();

  return {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        try {
          const r = await gen.next();
          if (r.done) close();
          return r;
        } catch (error) {
          close();
          if (signal.aborted && finished) return { value: undefined, done: true };
          throw error;
        }
      },
      return: async () => {
        close();
        await gen.return(undefined);
        return { value: undefined, done: true };
      },
    }),
    close,
    get closed() {
      return finished;
    },
  };
}
