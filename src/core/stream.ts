import { type Clock, systemClock } from './clock.js';
import { TickwireError } from './errors.js';

/** Minimal WebSocket surface used by tickwire (the WHATWG `WebSocket` of Node 22+, browsers, or the `ws` package). */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

export interface BackoffOptions {
  /** First reconnection delay in ms (default 500). */
  initialMs?: number;
  /** Maximum delay in ms (default 30 000). */
  maxMs?: number;
  /** Growth factor (default 2). */
  factor?: number;
  /** Random jitter ratio, 0 to 1 (default 0.2). */
  jitter?: number;
  /** Give up after this many consecutive failed attempts (default: never). */
  maxAttempts?: number;
}

export type StreamStatus =
  | { type: 'connecting'; attempt: number }
  | { type: 'open' }
  | { type: 'reconnecting'; attempt: number; delayMs: number; reason: string }
  | { type: 'dropped'; count: number }
  | { type: 'closed'; error?: Error };

export interface StreamOptions {
  /** Stops the stream when aborted. */
  signal?: AbortSignal;
  /** Connection lifecycle callback (connecting, open, reconnecting, closed…). */
  onStatus?: (status: StreamStatus) => void;
  backoff?: BackoffOptions;
  /** Reconnect when nothing is received for this long, in ms (default 60 000; 0 disables). */
  idleTimeoutMs?: number;
  /**
   * Maximum number of buffered items when the consumer is slower than the feed (default 10 000).
   * The oldest items are dropped beyond it and a `dropped` status is reported.
   */
  highWaterMark?: number;
}

/** A live feed: an async iterable you can stop with `close()`, `break`, or an `AbortSignal`. */
export interface TickStream<T> extends AsyncIterable<T> {
  close(): void;
  readonly closed: boolean;
}

export interface SocketSession<T> {
  /** Called on every (re)connection: send subscribe or auth messages here. */
  onOpen(send: (message: unknown) => void): void;
  /**
   * Turn one decoded message into items. Throw to stop the stream with that error
   * (for example a rejected subscription or credentials).
   */
  onMessage(message: unknown, send: (message: unknown) => void): T[];
}

export interface ReconnectingStreamConfig<T> extends StreamOptions {
  provider: string;
  url: string;
  WebSocket?: WebSocketConstructor;
  clock?: Clock;
  random?: () => number;
  session: SocketSession<T>;
}

const OPEN = 1;

export function resolveWebSocket(ctor?: WebSocketConstructor): WebSocketConstructor {
  const impl = ctor ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
  if (!impl) {
    throw new TickwireError(
      'No WebSocket implementation found. Use Node 22+, run Node 20 with --experimental-websocket, ' +
        'or pass one: new BinanceProvider({ WebSocket }) with WebSocket from the "ws" package.',
    );
  }
  return impl;
}

function decode(data: unknown): unknown {
  let text: string;
  if (typeof data === 'string') text = data;
  else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data);
  else if (ArrayBuffer.isView(data)) text = new TextDecoder().decode(data);
  else text = String(data);
  return JSON.parse(text);
}

/** Delay before reconnection attempt `attempt` (1-based). */
export function backoffDelay(attempt: number, options: BackoffOptions = {}, random: () => number = Math.random): number {
  const { initialMs = 500, maxMs = 30_000, factor = 2, jitter = 0.2 } = options;
  const base = Math.min(maxMs, initialMs * factor ** Math.max(0, attempt - 1));
  const spread = base * jitter;
  return Math.max(0, Math.round(base - spread + random() * 2 * spread));
}

/**
 * WebSocket feed that reconnects with exponential backoff and re-subscribes on every connection.
 * Exposed as an async iterable with a bounded buffer.
 */
export function createReconnectingStream<T>(config: ReconnectingStreamConfig<T>): TickStream<T> {
  const WebSocketImpl = resolveWebSocket(config.WebSocket);
  const clock = config.clock ?? systemClock;
  const random = config.random ?? Math.random;
  const idleTimeoutMs = config.idleTimeoutMs ?? 60_000;
  const highWaterMark = config.highWaterMark ?? 10_000;
  const maxAttempts = config.backoff?.maxAttempts ?? Infinity;

  const buffer: T[] = [];
  let waiter: { resolve: (r: IteratorResult<T>) => void; reject: (e: unknown) => void } | null = null;
  let finished = false;
  let failure: Error | undefined;
  let socket: WebSocketLike | null = null;
  let failedAttempts = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAbort: AbortController | null = null;
  let dropped = 0;

  const status = (s: StreamStatus) => {
    try {
      config.onStatus?.(s);
    } catch {
      // a status callback must never break the feed
    }
  };

  const push = (item: T) => {
    if (finished) return;
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.resolve({ value: item, done: false });
      return;
    }
    buffer.push(item);
    if (buffer.length > highWaterMark) {
      buffer.shift();
      dropped++;
      if (dropped === 1 || dropped % 1000 === 0) status({ type: 'dropped', count: dropped });
    }
  };

  const finish = (error?: Error) => {
    if (finished) return;
    finished = true;
    failure = error;
    clearTimeout(idleTimer);
    reconnectAbort?.abort();
    config.signal?.removeEventListener('abort', onAbort);
    const s = socket;
    socket = null;
    if (s) {
      s.onopen = s.onmessage = s.onclose = s.onerror = null;
      try {
        s.close(1000, 'closed by client');
      } catch {
        // ignore
      }
    }
    status(error ? { type: 'closed', error } : { type: 'closed' });
    if (waiter && buffer.length === 0) {
      const w = waiter;
      waiter = null;
      if (error) w.reject(error);
      else w.resolve({ value: undefined, done: true });
    }
  };

  const onAbort = () => finish();

  const armIdle = () => {
    clearTimeout(idleTimer);
    if (idleTimeoutMs > 0) {
      idleTimer = setTimeout(() => socket && dropConnection(socket, `no message for ${idleTimeoutMs} ms`), idleTimeoutMs);
    }
  };

  const dropConnection = (s: WebSocketLike, reason: string) => {
    if (finished || socket !== s) return;
    socket = null;
    clearTimeout(idleTimer);
    s.onopen = s.onmessage = s.onclose = s.onerror = null;
    try {
      s.close(4000, 'reconnecting');
    } catch {
      // ignore
    }
    void scheduleReconnect(reason);
  };

  const scheduleReconnect = async (reason: string) => {
    failedAttempts++;
    if (failedAttempts > maxAttempts) {
      finish(new TickwireError(`${config.provider}: stream gave up after ${maxAttempts} attempts (${reason})`, { provider: config.provider }));
      return;
    }
    const delayMs = backoffDelay(failedAttempts, config.backoff, random);
    status({ type: 'reconnecting', attempt: failedAttempts, delayMs, reason });
    reconnectAbort = new AbortController();
    try {
      await clock.sleep(delayMs, reconnectAbort.signal);
    } catch {
      return;
    }
    if (!finished) connect();
  };

  const connect = () => {
    status({ type: 'connecting', attempt: failedAttempts + 1 });
    let s: WebSocketLike;
    try {
      s = new WebSocketImpl(config.url);
    } catch (error) {
      void scheduleReconnect((error as Error).message);
      return;
    }
    socket = s;
    const send = (message: unknown) => {
      if (socket === s && s.readyState === OPEN) s.send(typeof message === 'string' ? message : JSON.stringify(message));
    };
    s.onopen = () => {
      if (socket !== s) return;
      status({ type: 'open' });
      armIdle();
      try {
        config.session.onOpen(send);
      } catch (error) {
        finish(error as Error);
      }
    };
    s.onmessage = (event) => {
      if (socket !== s) return;
      armIdle();
      let items: T[];
      try {
        items = config.session.onMessage(decode(event.data), send);
      } catch (error) {
        finish(error instanceof Error ? error : new TickwireError(String(error), { provider: config.provider }));
        return;
      }
      failedAttempts = 0;
      for (const item of items) push(item);
    };
    s.onerror = () => {
      // 'close' always follows; reconnection happens there.
    };
    s.onclose = (event) => {
      dropConnection(s, `connection closed${event?.code ? ` (code ${event.code})` : ''}`);
    };
  };

  if (config.signal?.aborted) {
    finished = true;
  } else {
    config.signal?.addEventListener('abort', onAbort, { once: true });
    connect();
  }

  const iterator: AsyncIterator<T> = {
    next() {
      if (buffer.length > 0) return Promise.resolve({ value: buffer.shift() as T, done: false });
      if (finished) return failure ? Promise.reject(failure) : Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve, reject) => {
        waiter = { resolve, reject };
      });
    },
    return() {
      finish();
      buffer.length = 0;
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
