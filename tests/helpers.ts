import { readFileSync } from 'node:fs';
import type { Clock, FetchLike, WebSocketLike } from '../src/index.js';

export function fixture<T = unknown>(path: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/${path}`, import.meta.url), 'utf8')) as T;
}

export interface Route {
  /** Substring or pattern the request URL must match. */
  match: string | RegExp;
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
  /** Keep answering this route instead of consuming it. */
  repeat?: boolean;
}

/** fetch stub: answers from fixtures, records every request, fails on an unexpected URL. */
export function mockFetch(routes: Route[]) {
  const calls: { url: string; headers: Record<string, string>; method: string; body?: string }[] = [];
  const queue = [...routes];
  const fetch: FetchLike = async (url, init) => {
    calls.push({
      url,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      method: init?.method ?? 'GET',
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
    });
    const i = queue.findIndex((r) => (typeof r.match === 'string' ? url.includes(r.match) : r.match.test(url)));
    if (i < 0) throw new Error(`unexpected request ${url}`);
    const route = queue[i]!;
    if (!route.repeat) queue.splice(i, 1);
    const body = typeof route.body === 'string' ? route.body : JSON.stringify(route.body);
    const status = route.status ?? 200;
    return new Response(status === 204 ? null : body, { status, headers: route.headers ?? {} });
  };
  return { fetch, calls };
}

/** Manual clock: sleep resolves when time is advanced past its deadline. */
export class FakeClock implements Clock {
  private timers: { at: number; resolve: () => void }[] = [];
  constructor(public time = Date.UTC(2026, 11, 1)) {}
  now = () => this.time;
  sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const timer = { at: this.time + ms, resolve };
      this.timers.push(timer);
      signal?.addEventListener('abort', () => {
        this.timers = this.timers.filter((t) => t !== timer);
        reject(signal.reason);
      });
    });
  async advance(ms: number) {
    this.time += ms;
    const due = this.timers.filter((t) => t.at <= this.time);
    this.timers = this.timers.filter((t) => t.at > this.time);
    for (const t of due) t.resolve();
    await flush();
  }
  get pending() {
    return this.timers.length;
  }
}

/** Instant clock: sleeps resolve immediately but time still moves forward. */
export function instantClock(start = Date.UTC(2026, 11, 1)): Clock & { slept: number[] } {
  let time = start;
  const slept: number[] = [];
  return {
    slept,
    now: () => time,
    sleep: async (ms) => {
      slept.push(ms);
      time += ms;
    },
  };
}

export async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

/** In-memory WebSocket controlled by the test. */
export class FakeSocket implements WebSocketLike {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: unknown[] = [];
  closed = false;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  static reset() {
    FakeSocket.instances = [];
  }
  static get last(): FakeSocket {
    const s = FakeSocket.instances[FakeSocket.instances.length - 1];
    if (!s) throw new Error('no socket');
    return s;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(message: unknown) {
    this.onmessage?.({ data: typeof message === 'string' ? message : JSON.stringify(message) });
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

/** Collect `n` items from an async iterable. */
export async function take<T>(iterable: AsyncIterable<T>, n: number): Promise<T[]> {
  const out: T[] = [];
  if (n === 0) return out;
  for await (const item of iterable) {
    out.push(item);
    if (out.length >= n) break;
  }
  return out;
}
