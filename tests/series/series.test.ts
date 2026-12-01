import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ago,
  checkCandles,
  cleanCandles,
  FileStore,
  liveCandles,
  loadCandles,
  MemoryStore,
  mergeRanges,
  missingRanges,
  nextPeriod,
  periodFloor,
  resolveTime,
  watch,
  type Clock,
  type WatchEvent,
} from '../../src/index.js';
import { flush, take } from '../helpers.js';
import { candle, FakeProvider, H, T0 } from './fake.js';

/** Pull n items from one iterator without closing it. */
async function pull<T>(it: AsyncIterator<T>, n: number): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < n; i++) {
    const r = await it.next();
    if (r.done) break;
    out.push(r.value);
  }
  return out;
}

const clockAt = (time: number): Clock & { time: number } => {
  const c = { time, now: () => c.time, sleep: async () => {} };
  return c;
};

describe('time helpers', () => {
  it('counts durations back from now, months on the calendar', () => {
    const now = Date.UTC(2026, 2, 31, 12);
    expect(ago('7d', now)).toBe(now - 7 * 86_400_000);
    expect(ago('90m', now)).toBe(now - 90 * 60_000);
    expect(new Date(ago('1mo', now)).toISOString()).toBe('2026-02-28T12:00:00.000Z');
    expect(new Date(ago('1y', now)).toISOString()).toBe('2025-03-31T12:00:00.000Z');
    expect(() => ago('soon', now)).toThrow(/Invalid duration/);
    expect(resolveTime('2026-01-01T00:00:00Z', now)).toBe(Date.UTC(2026, 0, 1));
    expect(resolveTime('6mo', now)).toBe(Date.UTC(2025, 8, 30, 12));
  });

  it('floors and steps periods, including weeks and months', () => {
    const t = Date.UTC(2026, 11, 2, 15, 42); // Wednesday
    expect(periodFloor(t, '1h')).toBe(Date.UTC(2026, 11, 2, 15));
    expect(periodFloor(t, '4h')).toBe(Date.UTC(2026, 11, 2, 12));
    expect(new Date(periodFloor(t, '1w')).getUTCDay()).toBe(1);
    expect(periodFloor(t, '1M')).toBe(Date.UTC(2026, 11, 1));
    expect(periodFloor(t, '3M')).toBe(Date.UTC(2026, 9, 1));
    expect(nextPeriod(Date.UTC(2026, 0, 1), '1M')).toBe(Date.UTC(2026, 1, 1));
    expect(nextPeriod(T0, '1h')).toBe(T0 + H);
  });
});

describe('checkCandles / cleanCandles', () => {
  it('reports gaps, duplicates, order and misalignment', () => {
    const list = [candle(T0), candle(T0 + H), candle(T0 + 4 * H), candle(T0 + H), candle(T0 + 5 * H + 60_000)];
    const r = checkCandles(list, '1h');
    expect(r.gaps).toEqual([
      { from: T0 + 2 * H, to: T0 + 3 * H, missing: 2 },
      { from: T0 + 5 * H, to: T0 + 5 * H, missing: 1 },
    ]);
    expect(r.duplicates).toEqual([T0 + H]);
    expect(r.unordered).toBe(true);
    expect(r.misaligned).toEqual([T0 + 5 * H + 60_000]);
    expect(r.count).toBe(5);
  });

  it('keeps closed candles over forming ones and sorts', () => {
    const cleaned = cleanCandles([candle(T0 + H, 2), candle(T0, 1, true), candle(T0, 9, false), candle(T0 + H, 3)]);
    expect(cleaned.map((c) => [c.time, c.close])).toEqual([
      [T0, 1],
      [T0 + H, 3],
    ]);
  });

  it('flags forming candles inside a series', () => {
    expect(checkCandles([candle(T0, 1, false), candle(T0 + H)], '1h').formingInside).toEqual([T0]);
  });
});

describe('ranges', () => {
  it('merges and subtracts', () => {
    expect(mergeRanges([[5, 9], [0, 4], [20, 30], [25, 26]])).toEqual([[0, 9], [20, 30]]);
    expect(missingRanges([[0, 9], [20, 30]], 5, 40)).toEqual([[10, 19], [31, 40]]);
    expect(missingRanges([], 1, 2)).toEqual([[1, 2]]);
    expect(missingRanges([[0, 100]], 10, 20)).toEqual([]);
  });
});

describe('loadCandles', () => {
  const series = (n: number) => Array.from({ length: n }, (_, i) => candle(T0 + i * H, 100 + i));

  it('fetches once, then serves the cached range and only fetches what is new', async () => {
    const clock = clockAt(T0 + 48 * H + 30 * 60_000);
    const provider = new FakeProvider(series(49), clock.now);
    const store = new MemoryStore();
    const first = await loadCandles({ provider, instrument: 'BTC/USD', timeframe: '1h', from: T0, store, clock });
    expect(first).toHaveLength(48);
    expect(first.every((c) => c.closed)).toBe(true);
    expect(provider.requests).toHaveLength(1);

    const again = await loadCandles({ provider, instrument: 'BTC/USD', timeframe: '1h', from: T0 + 10 * H, to: T0 + 20 * H, store, clock });
    expect(again.map((c) => c.time)).toEqual(Array.from({ length: 11 }, (_, i) => T0 + (10 + i) * H));
    expect(provider.requests).toHaveLength(1);

    clock.time += 3 * H;
    provider.data = series(52);
    const later = await loadCandles({ provider, instrument: 'BTC/USD', timeframe: '1h', from: T0, store, clock });
    expect(later).toHaveLength(51);
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]!.from).toBe(T0 + 48 * H);
  });

  it('remembers old ranges with no data, but refetches recent ones that were not published yet', async () => {
    const clock = clockAt(T0 + 100 * H + 60_000);
    const data = series(101).filter((c) => (c.time < T0 + 20 * H || c.time >= T0 + 30 * H) && c.time !== T0 + 99 * H);
    const provider = new FakeProvider(data, clock.now);
    const store = new MemoryStore();
    await loadCandles({ provider, instrument: 'X/Y', timeframe: '1h', from: T0, store, clock });
    const before = provider.requests.length;
    provider.data = series(101);
    const second = await loadCandles({ provider, instrument: 'X/Y', timeframe: '1h', from: T0, store, clock });
    // the old hole (20..29) is trusted as empty; the last hour (99) is fetched again and now present
    expect(provider.requests.length).toBe(before + 1);
    expect(second.some((c) => c.time === T0 + 99 * H)).toBe(true);
    expect(second.some((c) => c.time === T0 + 25 * H)).toBe(false);
  });

  it('adds the forming candle on request, never stores it, and works without a store', async () => {
    const clock = clockAt(T0 + 10 * H + 5 * 60_000);
    const provider = new FakeProvider(series(11), clock.now);
    const list = await loadCandles({ provider, instrument: 'X/Y', timeframe: '1h', from: '2h', forming: true, clock });
    expect(list.map((c) => [c.time, c.closed])).toEqual([
      [T0 + 8 * H, true],
      [T0 + 9 * H, true],
      [T0 + 10 * H, false],
    ]);
    await expect(loadCandles({ provider, instrument: 'X/Y', timeframe: '1h', from: T0 + 5 * H, to: T0, clock })).rejects.toThrow(/before/);
  });

  it('splits very long ranges into chunks', async () => {
    const clock = clockAt(T0 + 25_000 * 60_000);
    const minutes = Array.from({ length: 25_000 }, (_, i) => candle(T0 + i * 60_000));
    const provider = new FakeProvider(minutes, clock.now);
    const ranges: number[] = [];
    const list = await loadCandles({ provider, instrument: 'X/Y', timeframe: '1m', from: T0, clock, onFetch: (r) => ranges.push(r.candles) });
    expect(list).toHaveLength(25_000);
    expect(ranges).toEqual([10_000, 10_000, 5_000]);
  });
});

describe('FileStore', () => {
  let dir: string;
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('persists candles and ranges as JSON Lines, survives a torn line, keeps 1M apart from 1m', async () => {
    dir = await mkdtemp(join(tmpdir(), 'tickwire-'));
    const store = new FileStore(dir);
    const key = { provider: 'binance', symbol: 'BTC/USDT', timeframe: '1h' as const };
    await store.append(key, [candle(T0), candle(T0 + H), candle(T0 + 2 * H, 1, false)], [[T0, T0 + 2 * H - 1]]);
    await store.append(key, [candle(T0 + H, 7)], [[T0 + H, T0 + 2 * H - 1]]);
    const file = join(dir, 'binance', 'BTC%2FUSDT', '1h.jsonl');
    const { appendFile } = await import('node:fs/promises');
    await appendFile(file, '{"time":12');
    const read = await new FileStore(dir).read(key);
    expect(read.candles.map((c) => [c.time, c.close])).toEqual([
      [T0, 100],
      [T0 + H, 7],
    ]);
    expect(read.covered).toEqual([[T0, T0 + 2 * H - 1]]);
    expect((await readFile(file, 'utf8')).trim().split('\n')).toHaveLength(2); // compacted

    await store.append({ ...key, timeframe: '1M' }, [candle(T0)], []);
    expect((await store.read({ ...key, timeframe: '1m' })).candles).toEqual([]);
    expect((await store.read({ ...key, timeframe: '1M' })).candles).toHaveLength(1);

    await store.clear(key);
    expect((await store.read(key)).candles).toEqual([]);
  });
});

describe('liveCandles', () => {
  it('emits history then live candles without overlap, and fills skipped periods from history', async () => {
    const clock = clockAt(T0 + 5 * H + 10 * 60_000);
    const provider = new FakeProvider(
      Array.from({ length: 6 }, (_, i) => candle(T0 + i * H, i)),
      clock.now,
    );
    const store = new MemoryStore();
    const stream = liveCandles({ provider, instrument: 'BTC/USD', timeframe: '1h', history: 3, store, clock });
    const it = stream[Symbol.asyncIterator]();
    const head = await pull(it, 3);
    expect(head.map((c) => c.time)).toEqual([T0 + 2 * H, T0 + 3 * H, T0 + 4 * H]);

    const feed = provider.feeds[0]!;
    feed.push(candle(T0 + 4 * H, 4)); // overlap: dropped
    feed.push(candle(T0 + 5 * H, 5.5, false));
    feed.push(candle(T0 + 5 * H, 5.9, true));
    // reconnection: hours 6 and 7 were missed
    clock.time = T0 + 8 * H + 60_000;
    provider.data.push(candle(T0 + 6 * H, 6), candle(T0 + 7 * H, 7), candle(T0 + 8 * H, 8));
    feed.push(candle(T0 + 8 * H, 8, false));
    const rest = await pull(it, 5);
    expect(rest.map((c) => [c.time, c.close, c.closed])).toEqual([
      [T0 + 5 * H, 5.5, false],
      [T0 + 5 * H, 5.9, true],
      [T0 + 6 * H, 6, true],
      [T0 + 7 * H, 7, true],
      [T0 + 8 * H, 8, false],
    ]);
    expect((await store.read({ provider: 'fake', symbol: 'BTC/USD', timeframe: '1h' })).candles.map((c) => c.time)).toContain(T0 + 7 * H);
    stream.close();
    expect(feed.closed).toBe(true);
    expect(stream.closed).toBe(true);
  });

  it('stops on abort', async () => {
    const clock = clockAt(T0 + 2 * H);
    const provider = new FakeProvider([candle(T0), candle(T0 + H)], clock.now);
    const ac = new AbortController();
    const stream = liveCandles({ provider, instrument: 'X/Y', timeframe: '1h', history: 5, clock, signal: ac.signal });
    const it = stream[Symbol.asyncIterator]();
    expect((await it.next()).value?.time).toBe(T0);
    await it.next();
    const pending = it.next();
    ac.abort();
    expect((await pending).done).toBe(true);
  });
});

describe('watch', () => {
  it('triggers on the edge, per instrument, only on live closed candles by default', async () => {
    const clock = clockAt(T0 + 3 * H + 60_000);
    const provider = new FakeProvider([candle(T0, 50), candle(T0 + H, 10), candle(T0 + 2 * H, 10)], clock.now);
    const w = watch({
      provider,
      instruments: ['AAA/USD', 'BBB/USD'],
      timeframe: '1h',
      name: 'dip',
      history: 10,
      clock,
      when: ({ candle: c, closes }) => c.close < 20 && { close: c.close, n: closes.length },
    });
    await flush();
    const [a, b] = provider.feeds;
    a!.push(candle(T0 + 3 * H, 5, false)); // forming: ignored with on: close
    a!.push(candle(T0 + 3 * H, 5)); // triggers despite history being below 20 (history is not evaluated)
    a!.push(candle(T0 + 4 * H, 6)); // still true: no new trigger (edge)
    a!.push(candle(T0 + 5 * H, 30)); // re-arms
    a!.push(candle(T0 + 6 * H, 8)); // triggers again
    b!.push(candle(T0 + 3 * H, 50));
    const events = await take(w, 2);
    expect(events.map((e: WatchEvent) => [e.instrument, e.candle.time, e.detail])).toEqual([
      ['AAA/USD', T0 + 3 * H, { close: 5, n: 4 }],
      ['AAA/USD', T0 + 6 * H, { close: 8, n: 7 }],
    ]);
    expect(events[0]).toMatchObject({ type: 'trigger', name: 'dip', provider: 'fake', timeframe: '1h' });
    expect(w.closed).toBe(true);
    expect(provider.feeds.every((f) => f.closed)).toBe(true);
  });

  it('evaluates forming candles with on: update, every mode and a cooldown', async () => {
    const clock = clockAt(T0 + H + 60_000);
    const provider = new FakeProvider([candle(T0, 1)], clock.now);
    const w = watch({ provider, instruments: 'X/Y', timeframe: '1h', on: 'update', mode: 'every', cooldownMs: 10 * 60_000, clock, when: ({ candle: c }) => c.close > 2 });
    await flush();
    const f = provider.feeds[0]!;
    f.push(candle(T0 + H, 3, false));
    f.push(candle(T0 + H, 4, false)); // within cooldown
    await flush();
    clock.time += 11 * 60_000;
    f.push(candle(T0 + H, 5, false));
    const events = await take(w, 2);
    expect(events.map((e) => e.candle.close)).toEqual([3, 5]);
  });

  it('stops with the error thrown by the condition, unless onError is set', async () => {
    const clock = clockAt(T0 + H + 60_000);
    const provider = new FakeProvider([candle(T0, 1)], clock.now);
    const w = watch({ provider, instruments: 'X/Y', timeframe: '1h', clock, when: () => { throw new Error('bad rule'); } });
    await flush();
    provider.feeds[0]!.push(candle(T0 + H));
    await expect(take(w, 1)).rejects.toThrow('bad rule');

    const errors: unknown[] = [];
    const w2 = watch({ provider, instruments: 'X/Y', timeframe: '1h', clock, onError: (e) => errors.push(e), when: ({ candle: c }) => { if (c.close === 100) throw new Error('x'); return true; } });
    await flush();
    const f = provider.feeds[provider.feeds.length - 1]!;
    f.push(candle(T0 + H, 100));
    f.push(candle(T0 + 2 * H, 101));
    expect((await take(w2, 1))[0]!.candle.close).toBe(101);
    expect(errors).toHaveLength(1);
  });

  it('validates its options', () => {
    const provider = new FakeProvider([], () => T0);
    expect(() => watch({ provider, instruments: [], timeframe: '1h', when: () => true })).toThrow(/instrument/);
    expect(() => watch({ provider, instruments: 'X/Y', timeframe: '1h', history: 0, when: () => true })).toThrow(/history/);
  });
});
