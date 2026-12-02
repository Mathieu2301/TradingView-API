import { afterEach, describe, expect, it } from 'vitest';
import {
  checkProvider,
  combineProviders,
  compareCandles,
  createProvider,
  defineProvider,
  fillVenues,
  hasProvider,
  importFills,
  instrument,
  InvalidArgumentError,
  liveCandles,
  NetworkError,
  NotSupportedError,
  ProviderError,
  registerProvider,
  unregisterFillSource,
  unregisterProvider,
  usePlugin,
  type Candle,
  type ProviderDefinition,
  type SourceCandle,
  type SourceEvent,
  type StreamStatus,
} from '../../src/index.js';
import { instantClock, take } from '../helpers.js';

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 2);

/** Hourly candles up to the clock, the running hour included, closing at 100 + hour index (+ minutes / 100 while forming). */
function hourly(now: () => number, opts: { scale?: number } = {}): (i: unknown, tf: unknown, q: { from?: number; to: number }) => Promise<SourceCandle[]> {
  return async (_i, _tf, q) => {
    const out: SourceCandle[] = [];
    const end = Math.min(q.to, now());
    for (let t = q.from ?? T0; t <= end; t += H) {
      const k = (t - T0) / H;
      const running = t + H > now();
      const close = (100 + k + (running ? Math.floor((now() - t) / 60_000) / 100 : 0)) * (opts.scale ?? 1);
      out.push({ time: t, open: close, high: close + 1, low: close - 1, close, volume: 10 });
    }
    // Unsorted, with a duplicate: defineProvider cleans it up.
    return [...out.reverse(), ...out.slice(0, 1)];
  };
}

function source(over: Partial<ProviderDefinition> = {}, clock = instantClock(T0 + 30 * H + 20 * 60_000)): ProviderDefinition {
  return { id: 'my-feed', timeframes: ['1h'], getCandles: hourly(clock.now), clock, ...over };
}

afterEach(() => {
  unregisterProvider('my-feed');
  unregisterProvider('other');
  unregisterFillSource('my-broker');
});

describe('defineProvider', () => {
  it('sorts, de-duplicates, trims to the query and deduces closed', async () => {
    const p = defineProvider(source());
    expect(p.capabilities).toMatchObject({ candleTimeframes: ['1h'], streamTimeframes: ['1h'], quotes: false, trades: false, polledCandles: true });
    const latest = await p.getCandles('EUR/USD', '1h', { limit: 3 });
    expect(latest.map((c) => (c.time - T0) / H)).toEqual([28, 29, 30]);
    expect(latest.map((c) => c.closed)).toEqual([true, true, false]);
    expect(latest[2]!.close).toBeCloseTo(130.2);
    const from = await p.getCandles('EUR/USD', '1h', { from: T0 + 5 * H, limit: 2 });
    expect(from.map((c) => (c.time - T0) / H)).toEqual([5, 6]);
    const range = await p.getCandles('EUR/USD', '1h', { from: T0 + 5 * H, to: T0 + 9 * H });
    expect(range).toHaveLength(5);
    expect(p.nativeSymbol('eur/usd')).toBe('EUR/USD');
  });

  it('reports errors in tickwire terms', async () => {
    const p = defineProvider(source());
    await expect(p.getCandles('X', '1d')).rejects.toBeInstanceOf(NotSupportedError);
    await expect(p.getQuote('X')).rejects.toBeInstanceOf(NotSupportedError);
    expect(() => p.streamTrades('X')).toThrow(NotSupportedError);
    const broken = defineProvider(source({ getCandles: async () => Promise.reject(new Error('boom')) }));
    await expect(broken.getCandles('X', '1h')).rejects.toMatchObject({ name: 'ProviderError', provider: 'my-feed', message: 'my-feed: boom' });
    const net = defineProvider(source({ getCandles: async () => Promise.reject(new NetworkError('down')) }));
    await expect(net.getCandles('X', '1h')).rejects.toBeInstanceOf(NetworkError);
    const bad = defineProvider(source({ getCandles: async () => [{ time: T0, open: 1, high: 1, low: 1, close: Number.NaN, volume: 0 }] }));
    await expect(bad.getCandles('X', '1h', { from: T0 })).rejects.toBeInstanceOf(ProviderError);
    expect(() => defineProvider(source({ id: 'My Feed' }))).toThrow(InvalidArgumentError);
    expect(() => defineProvider(source({ timeframes: [] }))).toThrow(InvalidArgumentError);
  });

  it('polls live candles: each change once, each close once', async () => {
    const clock = instantClock(T0 + 30 * H + 20 * 60_000);
    const p = defineProvider(source({ pollMs: 20 * 60_000 }, clock));
    const got = await take(p.streamCandles('EUR/USD', '1h'), 6);
    expect(got.map((c) => [(c.time - T0) / H, c.closed, Math.round(c.close * 100) / 100])).toEqual([
      [28, true, 128],
      [29, true, 129],
      [30, false, 130.2],
      [30, false, 130.4],
      [30, true, 130],
      [31, false, 131],
    ]);
  });

  it('retries transient errors while polling and ends on others', async () => {
    const clock = instantClock(T0 + 2 * H);
    let calls = 0;
    const statuses: StreamStatus['type'][] = [];
    const flaky = defineProvider(
      source(
        {
          getCandles: async (i, tf, q) => {
            calls++;
            if (calls === 1) throw new NetworkError('reset');
            if (calls === 3) throw new Error('bad payload');
            return hourly(clock.now)(i, tf, q);
          },
        },
        clock,
      ),
    );
    const stream = flaky.streamCandles('X', '1h', { onStatus: (s) => statuses.push(s.type), backoff: { initialMs: 1, jitter: 0 } });
    const seen: Candle[] = [];
    await expect(
      (async () => {
        for await (const c of stream) seen.push(c);
      })(),
    ).rejects.toThrow('my-feed: bad payload');
    expect(seen.length).toBeGreaterThan(0);
    expect(statuses).toEqual(['connecting', 'reconnecting', 'open', 'closed']);
    expect(stream.closed).toBe(true);
  });

  it('feeds liveCandles like a built-in provider', async () => {
    const clock = instantClock(T0 + 30 * H + 20 * 60_000);
    const p = defineProvider(source({ pollMs: 30 * 60_000 }, clock));
    const got = await take(liveCandles({ provider: p, instrument: 'EUR/USD', timeframe: '1h', history: 3, clock }), 7);
    expect(got.map((c) => [(c.time - T0) / H, c.closed, Math.round(c.close * 100) / 100])).toEqual([
      [27, true, 127],
      [28, true, 128],
      [29, true, 129],
      [30, false, 130.2],
      [30, false, 130.5],
      [30, true, 130],
      [31, false, 131.2],
    ]);
  });
});

describe('registry and plugins', () => {
  it('makes a custom source available by id', async () => {
    expect(hasProvider('my-feed')).toBe(false);
    expect(registerProvider(source())).toBe('my-feed');
    expect(hasProvider('MY-FEED')).toBe(true);
    expect((await createProvider('my-feed').getCandles('X', '1h', { limit: 1 })).length).toBe(1);
    expect(() => registerProvider(source({ id: 'binance' }))).toThrow(/built-in/);
    expect(() => createProvider('nope')).toThrow(/my-feed/);
    registerProvider((opts) => defineProvider(source({ id: String(opts['name'] ?? 'other') })), 'other');
    expect(createProvider('other', { name: 'x' } as never).id).toBe('x');
  });

  it('registers a plugin: providers and fill sources', async () => {
    const fill = { provider: 'my-broker', instrument: instrument('AAPL'), time: T0, side: 'buy' as const, price: 1, size: 1, fee: 0 };
    const done = usePlugin({ providers: [source()], fillSources: { 'My-Broker': async (o) => (o.from ? [fill] : []) } });
    expect(done).toEqual({ providers: ['my-feed'], fillSources: ['my-broker'] });
    expect(fillVenues()).toContain('my-broker');
    expect(await importFills('my-broker', { from: '2026-01-01' })).toEqual([fill]);
    expect(() => usePlugin({ fillSources: { kraken: async () => [] } })).toThrow(/built-in/);
    expect(usePlugin(source({ id: 'other' }))).toEqual({ providers: ['other'], fillSources: [] });
  });
});

describe('combineProviders', () => {
  it('routes per instrument and falls back when a source fails', async () => {
    const clock = instantClock(T0 + 10 * H);
    const down = defineProvider(source({ id: 'down', getCandles: async () => Promise.reject(new NetworkError('down')) }, clock));
    const a = defineProvider(source({ id: 'a' }, clock));
    const b = defineProvider(source({ id: 'b', timeframes: ['1h', '1d'] }, clock));
    const events: SourceEvent[] = [];
    const c = combineProviders({ providers: [down, a], route: (i) => (i.assetClass === 'stock' ? b : undefined), onSource: (e) => events.push(e) });
    expect(c.id).toBe('combined:down+a');
    expect(c.capabilities.candleTimeframes).toEqual(['1h']);
    await c.getCandles('BTC/USD', '1h', { limit: 1 });
    expect(events.map((e) => [e.provider, e.error?.message])).toEqual([
      ['down', 'down'],
      ['a', undefined],
    ]);
    events.length = 0;
    await c.getCandles('AAPL', '1d', { limit: 1 });
    expect(events.map((e) => e.provider)).toEqual(['b']);
    const allDown = combineProviders({ providers: [down, down] });
    await expect(allDown.getCandles('X', '1h')).rejects.toThrow(/every source failed/);
    await expect(c.getQuote('BTC/USD')).rejects.toThrow(/every source failed/);
    await expect(c.getCandles('BTC/USD', '1h', { limit: 0 })).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(() => c.streamTrades('BTC/USD')).toThrow(NotSupportedError);
    expect(() => combineProviders({})).toThrow(InvalidArgumentError);
  });
});

describe('compareCandles and checkProvider', () => {
  it('reports missing periods and price differences', async () => {
    const now = Date.now();
    const base = Math.floor(now / H) * H - 30 * H;
    const series = (scale: number, skip?: number) =>
      defineProvider({
        id: `s${scale}`,
        timeframes: ['1h'],
        getCandles: async (_i, _tf, q) => {
          const out: SourceCandle[] = [];
          for (let t = base; t <= q.to; t += H) if ((t - base) / H !== skip) out.push({ time: t, open: 100 * scale, high: 101 * scale, low: 99 * scale, close: 100 * scale, volume: 5 * scale });
          return out;
        },
      });
    const r = await compareCandles([series(1), { provider: series(1.01, 3), instrument: 'BTC/USDT' }], 'BTC/USD', '1h', { from: base, tolerancePct: 0.5, maxListed: 2 });
    expect(r.reference).toEqual({ provider: 's1', symbol: 'BTC/USD', candles: r.reference.candles });
    const s = r.sources[0]!;
    expect(s).toMatchObject({ provider: 's1.01', symbol: 'BTC/USDT', missing: 1, extra: 0, divergent: s.common });
    expect(s.maxAbsDiffPct).toBeCloseTo(1);
    expect(s.volumeRatio).toBeCloseTo(1.01);
    expect(s.worst).toHaveLength(2);
    await expect(compareCandles([series(1)], 'X', '1h')).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('checks the provider contract', async () => {
    const clock = instantClock(T0 + 60 * H + 5 * 60_000);
    const good = await checkProvider(defineProvider(source({ pollMs: 60_000 }, clock)), 'EUR/USD', { stream: true });
    expect(good.ok).toBe(true);
    expect(good.checks.filter((c) => c.skipped).map((c) => c.name)).toEqual(['quote: bid <= ask']);

    // A source that ignores `limit`, `from` and `to`, and shifts its candles by a minute.
    const sloppy = {
      ...defineProvider(source({}, clock)),
      capabilities: { candleTimeframes: ['1h' as const], streamTimeframes: [], candlesFromTrades: false },
      getCandles: async () => (await hourly(clock.now)(0, 0, { to: clock.now() })).map((c) => ({ ...c, time: c.time + 60_000, closed: true })),
    };
    const bad = await checkProvider(sloppy as never, 'EUR/USD');
    expect(bad.ok).toBe(false);
    expect(bad.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual([
      'latest candles',
      'candles are ascending, aligned and consistent',
      'from + limit: the first candles from `from`',
      'to + limit: the last candles up to `to`',
      'from + to: the same closed candles as the latest request',
      'unsupported timeframe is refused',
      'quote: bid <= ask',
    ]);
  });
});
