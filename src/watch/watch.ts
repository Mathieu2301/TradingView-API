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

interface Evaluator {
  /** Feed one candle; returns the event to emit, if any. Throws what the condition throws (without onError). */
  (candle: Candle, live: boolean): WatchEvent | undefined;
}

/** Add or replace the newest candle, keeping at most `max`. */
function remember(window: Candle[], c: Candle, max: number): void {
  if (window.length && window[window.length - 1]!.time === c.time) window[window.length - 1] = c;
  else window.push(c);
  if (window.length > max) window.splice(0, window.length - max);
}

/** Runs the condition; a throw goes to `onError` when set (result: undefined). */
function check(options: WatchOptions, ctx: WatchContext): unknown {
  if (!options.onError) return options.when(ctx);
  try {
    return options.when(ctx);
  } catch (error) {
    options.onError(error, ctx);
    return undefined;
  }
}

/** Edge, every and cooldown rules: decides whether a true condition fires. */
function gate(options: WatchOptions, clock: Clock): (active: boolean) => number | undefined {
  const edge = (options.mode ?? 'edge') === 'edge';
  const cooldownMs = options.cooldownMs ?? 0;
  let armed = true;
  let lastTrigger = -Infinity;
  return (active) => {
    if (!active) {
      armed = true;
      return undefined;
    }
    const now = clock.now();
    if ((edge && !armed) || now - lastTrigger < cooldownMs) return undefined;
    armed = false;
    lastTrigger = now;
    return now;
  };
}

function evaluator(options: WatchOptions, inst: Instrument, history: number, clock: Clock): Evaluator {
  const { name, provider, timeframe, evaluateHistory } = options;
  const onClose = (options.on ?? 'close') === 'close';
  const window: Candle[] = [];
  const fire = gate(options, clock);

  return (c, live) => {
    remember(window, c, history);
    if ((!live && !evaluateHistory) || (onClose && !c.closed)) return undefined;
    const candles = onClose ? window.filter((x) => x.closed) : window;
    const result = check(options, { instrument: inst, timeframe, candles, candle: c, closes: candles.map((x) => x.close) });
    const at = fire(Boolean(result));
    if (at === undefined) return undefined;
    return {
      type: 'trigger',
      ...(name !== undefined ? { name } : {}),
      instrument: inst.symbol,
      provider: provider.id,
      timeframe,
      at,
      candle: c,
      detail: result,
    };
  };
}

/** Async queue exposed as a TickStream. */
class EventQueue<T> {
  private readonly items: T[] = [];
  private waiter: { resolve: (r: IteratorResult<T>) => void; reject: (e: unknown) => void } | null = null;
  finished = false;
  private failure: unknown;

  constructor(private readonly onFinish: () => void) {}

  push(item: T) {
    if (this.finished) return;
    const w = this.waiter;
    this.waiter = null;
    if (w) w.resolve({ value: item, done: false });
    else this.items.push(item);
  }

  finish(error?: unknown) {
    if (this.finished) return;
    this.finished = true;
    this.failure = error;
    this.onFinish();
    const w = this.waiter;
    if (!w || this.items.length) return;
    this.waiter = null;
    if (error) w.reject(error);
    else w.resolve({ value: undefined, done: true });
  }

  stream(): TickStream<T> {
    const iterator: AsyncIterator<T> = {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.finished) return this.failure ? Promise.reject(this.failure) : Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) => {
          this.waiter = { resolve, reject };
        });
      },
      return: () => {
        this.finish();
        this.items.length = 0;
        return Promise.resolve({ value: undefined, done: true });
      },
    };
    const isFinished = () => this.finished;
    return {
      [Symbol.asyncIterator]: () => iterator,
      close: () => this.finish(),
      get closed() {
        return isFinished();
      },
    };
  }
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
  const clock = options.clock ?? systemClock;
  const controller = new AbortController();
  const feeds: TickStream<Candle>[] = [];
  const onAbort = () => controller.abort();
  const queue = new EventQueue<WatchEvent>(() => {
    options.signal?.removeEventListener('abort', onAbort);
    controller.abort();
    for (const f of feeds) f.close();
  });
  options.signal?.addEventListener('abort', onAbort, { once: true });
  controller.signal.addEventListener('abort', () => queue.finish(), { once: true });
  if (options.signal?.aborted) controller.abort();

  const {
    provider, timeframe, store, onStatus,
    when: _when, name: _name, instruments: _instruments, on: _on, mode: _mode, cooldownMs: _cooldown, history: _history,
    evaluateHistory: _evaluateHistory, signal: _signal, onError: _onError, clock: _clock,
    ...streamOptions
  } = options;
  let running = instruments.length;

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
    const evaluate = evaluator(options, inst, history, clock);
    void (async () => {
      try {
        for await (const c of feed) {
          const event = evaluate(c, live);
          if (event) queue.push(event);
        }
      } catch (error) {
        queue.finish(error);
        return;
      }
      if (--running === 0) queue.finish();
    })();
  }
  return queue.stream();
}
