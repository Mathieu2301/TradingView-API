import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backoffDelay, createReconnectingStream, ProviderError, type StreamStatus } from '../../src/index.js';
import { FakeClock, FakeSocket, flush } from '../helpers.js';

function makeStream(extra: Partial<Parameters<typeof createReconnectingStream<number>>[0]> = {}) {
  const clock = new FakeClock();
  const statuses: StreamStatus[] = [];
  const stream = createReconnectingStream<number>({
    provider: 'test',
    url: 'wss://feed.example.com',
    WebSocket: FakeSocket,
    clock,
    random: () => 0.5,
    idleTimeoutMs: 0,
    onStatus: (s) => statuses.push(s),
    session: {
      onOpen: (send) => send({ op: 'subscribe' }),
      onMessage: (msg) => {
        const m = msg as { n?: number; fatal?: boolean };
        if (m.fatal) throw new ProviderError('rejected');
        return m.n === undefined ? [] : [m.n];
      },
    },
    ...extra,
  });
  return { stream, clock, statuses };
}

beforeEach(() => FakeSocket.reset());
afterEach(() => vi.useRealTimers());

describe('backoffDelay', () => {
  it('grows exponentially up to the cap', () => {
    const mid = () => 0.5;
    expect([1, 2, 3, 4, 10].map((a) => backoffDelay(a, { initialMs: 100, maxMs: 1000 }, mid))).toEqual([100, 200, 400, 800, 1000]);
  });

  it('applies jitter within bounds', () => {
    expect(backoffDelay(1, { initialMs: 1000, jitter: 0.2 }, () => 0)).toBe(800);
    expect(backoffDelay(1, { initialMs: 1000, jitter: 0.2 }, () => 1)).toBe(1200);
  });
});

describe('createReconnectingStream', () => {
  it('subscribes on open and yields parsed items in order', async () => {
    const { stream } = makeStream();
    const s = FakeSocket.last;
    expect(s.url).toBe('wss://feed.example.com');
    s.open();
    expect(s.sent).toEqual([{ op: 'subscribe' }]);
    s.receive({ n: 1 });
    s.receive({ hello: true });
    s.receive({ n: 2 });
    const it = stream[Symbol.asyncIterator]();
    expect(await it.next()).toEqual({ value: 1, done: false });
    expect(await it.next()).toEqual({ value: 2, done: false });
    const pending = it.next();
    s.receive({ n: 3 });
    expect(await pending).toEqual({ value: 3, done: false });
    stream.close();
  });

  it('reconnects with backoff and re-subscribes', async () => {
    const { stream, clock, statuses } = makeStream({ backoff: { initialMs: 1000, jitter: 0 } });
    FakeSocket.last.open();
    FakeSocket.last.drop();
    expect(statuses.at(-1)).toMatchObject({ type: 'reconnecting', attempt: 1, delayMs: 1000 });
    await clock.advance(999);
    expect(FakeSocket.instances).toHaveLength(1);
    await clock.advance(1);
    expect(FakeSocket.instances).toHaveLength(2);
    // second failure before any message: the delay doubles
    FakeSocket.last.drop();
    expect(statuses.at(-1)).toMatchObject({ type: 'reconnecting', attempt: 2, delayMs: 2000 });
    await clock.advance(2000);
    const s = FakeSocket.last;
    s.open();
    expect(s.sent).toEqual([{ op: 'subscribe' }]);
    s.receive({ n: 7 });
    // a message resets the backoff
    s.drop();
    expect(statuses.at(-1)).toMatchObject({ type: 'reconnecting', attempt: 1, delayMs: 1000 });
    const [first] = await (async () => {
      for await (const n of stream) return [n];
      return [];
    })();
    expect(first).toBe(7);
    expect(stream.closed).toBe(true);
  });

  it('gives up after maxAttempts and rejects the iterator', async () => {
    const { stream, clock } = makeStream({ backoff: { initialMs: 10, jitter: 0, maxAttempts: 2 } });
    FakeSocket.last.drop();
    await clock.advance(10);
    FakeSocket.last.drop();
    await clock.advance(20);
    FakeSocket.last.drop();
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow(/gave up after 2 attempts/);
  });

  it('stops with the error thrown by the session (fatal)', async () => {
    const { stream, statuses } = makeStream();
    const s = FakeSocket.last;
    s.open();
    s.receive({ n: 1 });
    s.receive({ fatal: true });
    const it = stream[Symbol.asyncIterator]();
    expect(await it.next()).toEqual({ value: 1, done: false });
    await expect(it.next()).rejects.toBeInstanceOf(ProviderError);
    expect(s.closed).toBe(true);
    expect(statuses.at(-1)).toMatchObject({ type: 'closed' });
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('closes on break', async () => {
    const { stream } = makeStream();
    const s = FakeSocket.last;
    s.open();
    s.receive({ n: 1 });
    s.receive({ n: 2 });
    for await (const n of stream) {
      expect(n).toBe(1);
      break;
    }
    expect(s.closed).toBe(true);
    expect(stream.closed).toBe(true);
  });

  it('closes on abort and does not reconnect afterwards', async () => {
    const controller = new AbortController();
    const { stream, clock } = makeStream({ signal: controller.signal });
    const it = stream[Symbol.asyncIterator]();
    const pending = it.next();
    controller.abort();
    expect(await pending).toEqual({ value: undefined, done: true });
    await clock.advance(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('does not connect when the signal is already aborted', () => {
    const controller = new AbortController();
    controller.abort();
    const { stream } = makeStream({ signal: controller.signal });
    expect(FakeSocket.instances).toHaveLength(0);
    expect(stream.closed).toBe(true);
  });

  it('closing during a reconnect delay cancels it', async () => {
    const { stream, clock } = makeStream({ backoff: { initialMs: 1000, jitter: 0 } });
    FakeSocket.last.drop();
    stream.close();
    await clock.advance(5000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('drops the oldest items beyond the high-water mark', async () => {
    const { stream, statuses } = makeStream({ highWaterMark: 3 });
    const s = FakeSocket.last;
    s.open();
    for (let n = 1; n <= 5; n++) s.receive({ n });
    expect(statuses.filter((x) => x.type === 'dropped')).toHaveLength(1);
    const it = stream[Symbol.asyncIterator]();
    const got = [await it.next(), await it.next(), await it.next()].map((r) => r.value);
    expect(got).toEqual([3, 4, 5]);
    stream.close();
  });

  it('reconnects when the feed goes quiet', async () => {
    vi.useFakeTimers();
    const { stream, statuses } = makeStream({ idleTimeoutMs: 5000 });
    FakeSocket.last.open();
    vi.advanceTimersByTime(4999);
    expect(statuses.some((s) => s.type === 'reconnecting')).toBe(false);
    FakeSocket.last.receive({ hello: 1 });
    vi.advanceTimersByTime(4999);
    expect(statuses.some((s) => s.type === 'reconnecting')).toBe(false);
    vi.advanceTimersByTime(1);
    expect(statuses.at(-1)).toMatchObject({ type: 'reconnecting', reason: 'no message for 5000 ms' });
    expect(FakeSocket.instances[0]!.closed).toBe(true);
    stream.close();
  });

  it('accepts binary frames', async () => {
    const { stream } = makeStream();
    const s = FakeSocket.last;
    s.open();
    s.onmessage?.({ data: new TextEncoder().encode('{"n":42}') });
    expect((await stream[Symbol.asyncIterator]().next()).value).toBe(42);
    stream.close();
  });

  it('a throwing status callback does not break the feed', async () => {
    const { stream } = makeStream({
      onStatus: () => {
        throw new Error('oops');
      },
    });
    FakeSocket.last.open();
    FakeSocket.last.receive({ n: 1 });
    await flush();
    expect((await stream[Symbol.asyncIterator]().next()).value).toBe(1);
    stream.close();
  });

  it('explains how to get a WebSocket when none is available', () => {
    const original = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = undefined;
    try {
      expect(() =>
        createReconnectingStream({ provider: 't', url: 'wss://x', session: { onOpen: () => {}, onMessage: () => [] } }),
      ).toThrow(/No WebSocket implementation/);
    } finally {
      (globalThis as { WebSocket?: unknown }).WebSocket = original;
    }
  });
});
