import { describe, expect, it } from 'vitest';
import {
  addContext,
  bucket,
  chronologicalSplit,
  contextAt,
  groupBy,
  instrument,
  loadTripContext,
  localTime,
  MemoryStore,
  prepareSeries,
  roundTrips,
  summarize,
  type Candle,
  type Fill,
  type RoundTrip,
} from '../../src/index.js';
import { FakeProvider, H, T0 } from '../series/fake.js';

/** 300 hourly candles from 2026-11-01 (a Sunday), rising by 0.1 per hour, with a volume spike on candle 259. */
function series(): Candle[] {
  return Array.from({ length: 300 }, (_, i) => {
    const close = 100 + i * 0.1;
    return { time: T0 + i * H, open: close - 0.05, high: close + 1, low: close - 1, close, volume: i === 259 ? 10 : 1, closed: true };
  });
}

const BTC = instrument('BTC/USDT');
const fill = (side: 'buy' | 'sell', price: number, time: number, id: string): Fill => ({ provider: 'fake', instrument: BTC, time, side, price, size: 1, fee: 0, id });

describe('contextAt', () => {
  const entry = T0 + 260 * H + 30 * 60_000; // 2026-11-11 20:30 UTC, a Wednesday

  it('computes features from closed candles only', () => {
    const c = contextAt(prepareSeries(series(), '1h'), entry, 126.5);
    expect(c.bars).toBe(260);
    expect(c.close).toBeCloseTo(125.9);
    expect(c.trend).toBe('up');
    expect(c.sma50).toBeCloseTo(125.9 - 2.45);
    expect(c.sma200).toBeCloseTo(125.9 - 9.95);
    expect(c.sma50Slope).toBeCloseTo(123.45 / 122.45 - 1);
    expect(c.rsi14).toBeCloseTo(100);
    expect(c.atrPct).toBeGreaterThan(0);
    expect(c.rangeHigh).toBeCloseTo(126.9);
    expect(c.distToRangeHigh).toBeCloseTo(126.5 / 126.9 - 1);
    expect(c.volumeRatio).toBeCloseTo(10 / 1.45);
    expect(c).toMatchObject({ hour: 20, weekday: 3, hourUtc: 20, weekdayUtc: 3 });
    // Previous UTC day = 2026-11-10: candles 216..239.
    expect(c.prevDayHigh).toBeCloseTo(100 + 239 * 0.1 + 1);
    expect(c.prevDayLow).toBeCloseTo(100 + 216 * 0.1 - 1);
  });

  it('has no look-ahead: later candles do not change it', () => {
    const a = series();
    const b = series().map((c, i) => (i >= 260 ? { ...c, high: 1e6, low: 1, close: 5, volume: 1e6 } : c));
    expect(contextAt(prepareSeries(b, '1h'), entry, 126.5)).toEqual(contextAt(prepareSeries(a, '1h'), entry, 126.5));
  });

  it('uses the time zone for hour, weekday and days', () => {
    const c = contextAt(prepareSeries(series(), '1h'), entry, 126.5, { timeZone: 'Asia/Bangkok' });
    expect(c).toMatchObject({ hour: 3, weekday: 4, hourUtc: 20 });
    expect(localTime(entry, 'America/New_York')).toEqual({ day: '2026-11-11', hour: 15, weekday: 3 });
    expect(() => localTime(entry, 'Mars/Olympus')).toThrow(/time zone/);
  });

  it('leaves features undefined without enough history', () => {
    const c = contextAt(prepareSeries(series().slice(0, 30), '1h'), T0 + 30 * H, 103);
    expect(c.bars).toBe(30);
    expect(c.sma50).toBeUndefined();
    expect(c.trend).toBeUndefined();
    expect(c.rsi14).toBeDefined();
    expect(contextAt(prepareSeries([], '1h'), T0, 1)).toMatchObject({ bars: 0, hour: 0, weekday: 0 });
  });
});

describe('addContext and loadTripContext', () => {
  const entry = T0 + 260 * H + 30 * 60_000;
  const exit = T0 + 270 * H + 10 * 60_000;
  const { trips } = roundTrips([fill('buy', 126, entry, '1'), fill('sell', 127, exit, '2')]);

  it('adds entry, exit, MAE and MFE', () => {
    const [t] = addContext(trips, { 'BTC/USDT': series() });
    expect(t!.context.entry.bars).toBe(260);
    expect(t!.context.exit.bars).toBe(270);
    // Candles 260..270 overlap the trip: lows from 125, highs to 128.
    expect(t!.context.mfe).toBeCloseTo(128 / 126 - 1);
    expect(t!.context.mae).toBeCloseTo(1 - 125 / 126);
  });

  it('loads candles once per instrument, through the cache', async () => {
    const provider = new FakeProvider(series(), () => T0 + 400 * H);
    const store = new MemoryStore();
    const [t] = await loadTripContext(trips, { provider, store, timeframe: '1h' });
    expect(t!.context.entry.trend).toBe('up');
    const first = provider.requests.length;
    await loadTripContext(trips, { provider, store });
    expect(provider.requests.length).toBe(first);
    await expect(loadTripContext(trips)).rejects.toThrow(/provider/);
    const other = new FakeProvider(series(), () => T0 + 400 * H);
    const seen: string[] = [];
    const [m] = await loadTripContext(trips, {
      provider: (inst, venue) => {
        seen.push(`${venue}:${inst.symbol}`);
        return { provider: other, instrument: 'BTC/USD' };
      },
    });
    expect(seen).toEqual(['fake:BTC/USDT']);
    // 250 warm-up candles before the entry.
    expect(m!.context.entry.bars).toBe(250);
  });
});

function trip(i: number, ret: number, extra: Partial<RoundTrip> = {}): RoundTrip {
  return {
    id: `X#${i}`,
    provider: 'p',
    instrument: BTC,
    side: 'long',
    entryTime: T0 + i * H,
    exitTime: T0 + i * H + H / 2,
    durationMs: H / 2,
    entries: [],
    exits: [],
    entryPrice: 100,
    exitPrice: 100 * (1 + ret),
    size: 1,
    maxSize: 1,
    grossPnl: 100 * ret,
    fees: 0,
    pnl: 100 * ret,
    return: ret,
    unpricedFees: 0,
    ...extra,
  };
}

describe('summaries', () => {
  const trips = [trip(0, 0.02), trip(1, -0.01), trip(2, 0.03, { side: 'short' }), trip(3, 0), trip(4, -0.02, { side: 'short' })];

  it('summarizes', () => {
    const s = summarize(trips);
    expect(s).toMatchObject({ count: 5, wins: 2, losses: 2, winRate: 0.4 });
    expect(s.avgWin).toBeCloseTo(0.025);
    expect(s.avgLoss).toBeCloseTo(-0.015);
    expect(s.expectancy).toBeCloseTo(0.004);
    expect(s.profitFactor).toBeCloseTo(0.05 / 0.03);
    expect(s.pnlByQuote.USDT).toBeCloseTo(2);
    expect(summarize([trip(0, 0.01)]).profitFactor).toBe(Infinity);
    expect(summarize([]).expectancy).toBe(0);
    expect(summarize(trips, { value: (t) => t.pnl }).total).toBeCloseTo(2);
  });

  it('groups by path or function, in natural order', () => {
    const g = groupBy(trips, 'side');
    expect(g.map((x) => [x.group, x.count])).toEqual([
      ['long', 3],
      ['short', 2],
    ]);
    const byHour = groupBy(trips, (t) => new Date(t.entryTime).getUTCHours(), { minCount: 1 });
    expect(byHour.map((x) => x.group)).toEqual(['0', '1', '2', '3', '4']);
    expect(groupBy(trips, 'context.entry.trend')[0]!.group).toBe('n/a');
    expect(groupBy(trips, 'side', { minCount: 3 })).toHaveLength(1);
  });

  it('buckets values', () => {
    expect(bucket(10, [30, 50, 70])).toBe('<30');
    expect(bucket(42, [30, 50, 70])).toBe('30-50');
    expect(bucket(70, [30, 50, 70])).toBe('>=70');
    expect(bucket(undefined, [30])).toBeUndefined();
    expect(() => bucket(1, [])).toThrow();
  });

  it('splits chronologically without overlap', () => {
    const list = Array.from({ length: 10 }, (_, i) => trip(9 - i, 0.01));
    list.push(trip(5.5, 0.01, { exitTime: T0 + 8 * H }));
    const s = chronologicalSplit(list, 0.3);
    expect(s.test.map((t) => t.id)).toEqual(['X#6', 'X#7', 'X#8', 'X#9']);
    expect(s.cutoff).toBe(T0 + 6 * H);
    // X#5.5 is still open at the cutoff: dropped from train.
    expect(s.train.map((t) => t.id)).toEqual(['X#0', 'X#1', 'X#2', 'X#3', 'X#4', 'X#5']);
    expect(() => chronologicalSplit(list, 1)).toThrow();
  });
});
