import { systemClock, type Clock } from '../core/clock.js';
import { InvalidArgumentError } from '../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { Provider } from '../core/provider.js';
import type { StreamOptions, StreamStatus, TickStream } from '../core/stream.js';
import type { Timeframe } from '../core/timeframe.js';
import type { Candle, Instrument } from '../core/types.js';
import { liveCandles } from '../series/live.js';
import type { CandleStore } from '../series/store.js';

export interface WatchContext {
  readonly instrument: Instrument;
  readonly timeframe: Timeframe;
  /** Recent candles, oldest first. The last one is still forming when `on` is `'update'` and the period is running. */
  readonly candles: readonly Candle[];
  /** The newest candle (`candles.at(-1)`). */
  readonly candle: Candle;
  /** Closing prices of `candles`. */
  readonly closes: readonly number[];
}

/**
 * The condition. Return a falsy value when nothing happens; return `true` or any value describing the
 * setup (a message, an object) to trigger. That value is passed along as `detail`.
 */
export type WatchCondition = (ctx: WatchContext) => unknown;

export interface WatchOptions extends Omit<StreamOptions, 'signal' | 'onStatus'> {
  provider: Provider;
  /** One instrument or several, all watched with the same condition. */
  instruments: InstrumentLike | readonly InstrumentLike[];
  timeframe: Timeframe;
  when: WatchCondition;
  /** Name carried in every event, to tell watchers apart in a shared log. */
  name?: string;
  /** Evaluate on each closed candle (default) or on every live update. */
  on?: 'close' | 'update';
  /**
   * `edge` (default): trigger when the condition becomes true, then wait until it is false again.
   * `every`: trigger each time it is evaluated true.
   */
  mode?: 'edge' | 'every';
  /** Minimum time between two triggers for one instrument, in ms (default 0). */
  cooldownMs?: number;
  /** Candles kept in the context (default 300). Also the history loaded at start. */
  history?: number;
  /** Evaluate the condition on the history as it loads (default false: only live candles can trigger). */
  evaluateHistory?: boolean;
  store?: CandleStore;
  signal?: AbortSignal;
  onStatus?: (status: StreamStatus & { instrument: string }) => void;
  /** Called when the condition throws; the watcher keeps going. Default: the error is rethrown and stops it. */
  onError?: (error: unknown, ctx: WatchContext) => void;
  clock?: Clock;
}

export interface WatchEvent {
  type: 'trigger';
  name?: string;
  /** Canonical symbol. */
  instrument: string;
  provider: string;
  timeframe: Timeframe;
  /** When the trigger was emitted (ms). */
  at: number;
  /** The candle the condition fired on. */
  candle: Candle;
  /** What the condition returned. */
  detail: unknown;
}

/**
 * Watches one or more instruments and emits an event when the condition triggers.
 * Runs until closed; reconnections and missed candles are handled by `liveCandles`.
 *
 * ```ts
 * for await (const e of watch({ provider, instruments: ['ETH/USDT'], timeframe: '1h',
 *   when: ({ closes }) => (rsi(closes, 14).at(-1) ?? 50) < 30 && 'RSI 14 under 30' })) {
 *   console.log(JSON.stringify(e));
 * }
 * ```
 */
export function watch(options: WatchOptions): TickStream<WatchEvent> {
  const list = (Array.isArray(options.instruments) ? options.instruments : [options.instruments]) as InstrumentLike[];
  if (list.length === 0) throw new InvalidArgumentError('watch: at least one instrument is required');
  const instruments = list.map((i) => toInstrument(i));
  const history = options.history ?? 300;
  if (!(Number.isInteger(history) && history > 0)) throw new InvalidArgumentError('watch: history must be a positive integer');
  const on = options.on ?? 'close';
  const mode = options.mode ?? 'edge';
  const cooldownMs = options.cooldownMs ?? 0;
  const clock = options.clock ?? systemClock;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) controller.abort();

  const {
    provider,
    timeframe,
    when,
    name,
    instruments: _instruments,
    on: _on,
    mode: _mode,
    cooldownMs: _cooldown,
    history: _history,
    evaluateHistory,
    store,
    signal: _signal,
    onStatus,
    onError,
    clock: _clock,
    ...streamOptions
  } = options;

  const queue: WatchEvent[] = [];
  let waiter: { resolve: (r: IteratorResult<WatchEvent>) => void; reject: (e: unknown) => void } | null = null;
  let finished = false;
  let failure: unknown;
  let running = instruments.length;
  const feeds: TickStream<Candle>[] = [];

  const emit = (event: WatchEvent) => {
    if (finished) return;
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.resolve({ value: event, done: false });
    } else queue.push(event);
  };
  const finish = (error?: unknown) => {
    if (finished) return;
    finished = true;
    failure = error;
    options.signal?.removeEventListener('abort', onAbort);
    controller.abort();
    for (const f of feeds) f.close();
    if (waiter && queue.length === 0) {
      const w = waiter;
      waiter = null;
      if (error) w.reject(error);
      else w.resolve({ value: undefined, done: true });
    }
  };
  controller.signal.addEventListener('abort', () => finish(), { once: true });

  for (const inst of instruments) {
    let live = false;
    const feed = liveCandles({
      ...streamOptions,
      provider,
      instrument: inst,
      timeframe,
      history,
      signal: controller.signal,
      clock,
      ...(store ? { store } : {}),
      onHistoryEnd: () => {
        live = true;
      },
      ...(onStatus ? { onStatus: (s: StreamStatus) => onStatus({ ...s, instrument: inst.symbol }) } : {}),
    });
    feeds.push(feed);
    void (async () => {
      const window: Candle[] = [];
      let armed = true;
      let lastTrigger = -Infinity;
      try {
        for await (const c of feed) {
          if (window.length && window[window.length - 1]!.time === c.time) window[window.length - 1] = c;
          else window.push(c);
          if (window.length > history) window.splice(0, window.length - history);
          if (!live && !evaluateHistory) continue;
          if (on === 'close' && !c.closed) continue;
          const candles = on === 'close' ? window.filter((x) => x.closed) : window;
          const ctx: WatchContext = { instrument: inst, timeframe, candles, candle: c, closes: candles.map((x) => x.close) };
          let result: unknown;
          try {
            result = when(ctx);
          } catch (error) {
            if (!onError) throw error;
            onError(error, ctx);
            continue;
          }
          if (!result) {
            armed = true;
            continue;
          }
          const now = clock.now();
          if ((mode === 'edge' && !armed) || now - lastTrigger < cooldownMs) continue;
          armed = false;
          lastTrigger = now;
          emit({
            type: 'trigger',
            ...(name !== undefined ? { name } : {}),
            instrument: inst.symbol,
            provider: provider.id,
            timeframe,
            at: now,
            candle: c,
            detail: result,
          });
        }
      } catch (error) {
        if (!finished) finish(error);
        return;
      }
      if (--running === 0) finish();
    })();
  }

  const iterator: AsyncIterator<WatchEvent> = {
    next() {
      if (queue.length) return Promise.resolve({ value: queue.shift()!, done: false });
      if (finished) return failure ? Promise.reject(failure) : Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve, reject) => {
        waiter = { resolve, reject };
      });
    },
    return() {
      finish();
      queue.length = 0;
      return Promise.resolve({ value: undefined, done: true });
    },
  };
  return {
    [Symbol.asyncIterator]: () => iterator,
    close: () => finish(),
    get closed() {
      return finished;
    },
  };
}
