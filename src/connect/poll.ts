import { systemClock, type Clock } from '../core/clock.js';
import { NetworkError, ProviderError, RateLimitError } from '../core/errors.js';
import { backoffDelay, type StreamOptions, type StreamStatus, type TickStream } from '../core/stream.js';

export interface PollingStreamOptions extends Pick<StreamOptions, 'signal' | 'onStatus' | 'backoff'> {
  /** Delay between two polls, in ms. */
  intervalMs: number;
  clock?: Clock;
  random?: () => number;
}

/** Errors worth polling again for: the network, a rate limit, a server error. */
export function isTransient(error: unknown): boolean {
  if (error instanceof NetworkError || error instanceof RateLimitError) return true;
  return error instanceof ProviderError && error.status !== undefined && error.status >= 500;
}

/**
 * A live feed made of repeated requests: `poll` is called every `intervalMs` and what it returns is emitted.
 * Transient errors are retried with backoff (reported as `reconnecting`); any other error ends the stream.
 */
export function pollingStream<T>(poll: (signal: AbortSignal) => Promise<T[]>, options: PollingStreamOptions): TickStream<T> {
  const clock = options.clock ?? systemClock;
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (options.signal?.aborted) stop();
  else options.signal?.addEventListener('abort', stop, { once: true });
  let ended = false;
  const status = (s: StreamStatus) => {
    try {
      options.onStatus?.(s);
    } catch {
      // a status callback must never break the feed
    }
  };

  /** Next batch, or `undefined` once stopped. Retries transient errors. */
  async function next(): Promise<T[] | undefined> {
    for (let failures = 0; ; ) {
      try {
        return await poll(controller.signal);
      } catch (error) {
        if (controller.signal.aborted) return undefined;
        if (!isTransient(error) || ++failures > (options.backoff?.maxAttempts ?? Infinity)) throw error;
        const delayMs = backoffDelay(failures, options.backoff, options.random);
        status({ type: 'reconnecting', attempt: failures, delayMs, reason: (error as Error).message });
        if (!(await pause(delayMs))) return undefined;
      }
    }
  }

  async function pause(ms: number): Promise<boolean> {
    try {
      await clock.sleep(ms, controller.signal);
      return true;
    } catch {
      return false;
    }
  }

  async function* run(): AsyncGenerator<T> {
    let error: Error | undefined;
    try {
      status({ type: 'connecting', attempt: 1 });
      for (let first = true; !controller.signal.aborted; first = false) {
        const items = await next();
        if (!items) break;
        if (first) status({ type: 'open' });
        yield* items;
        if (!(await pause(options.intervalMs))) break;
      }
    } catch (e) {
      error = e as Error;
      throw e;
    } finally {
      ended = true;
      options.signal?.removeEventListener('abort', stop);
      status(error ? { type: 'closed', error } : { type: 'closed' });
    }
  }

  const generator = run();
  return {
    [Symbol.asyncIterator]: () => generator,
    close: () => {
      stop();
      void generator.return(undefined);
    },
    get closed() {
      return ended || controller.signal.aborted;
    },
  };
}
