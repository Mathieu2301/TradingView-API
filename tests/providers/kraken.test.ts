import { beforeEach, describe, expect, it } from 'vitest';
import { KrakenProvider, NotSupportedError, ProviderError, RateLimitError } from '../../src/index.js';
import { FakeSocket, fixture, instantClock, mockFetch, take } from '../helpers.js';

const ohlc = fixture<{ result: { 'BTC/USD': unknown[][]; last: number } }>('kraken/ohlc-1h.json');
const rows = ohlc.result['BTC/USD'];
const HOUR = 3_600_000;
const lastOpen = (rows[rows.length - 1]![0] as number) * 1000;

function provider(routes: Parameters<typeof mockFetch>[0], now = lastOpen + 30 * 60_000) {
  const m = mockFetch(routes);
  return { p: new KrakenProvider({ fetch: m.fetch, clock: instantClock(now), WebSocket: FakeSocket }), calls: m.calls };
}

beforeEach(() => FakeSocket.reset());

describe('KrakenProvider', () => {
  it('uses BASE/QUOTE pair names', () => {
    const { p } = provider([]);
    expect(p.nativeSymbol('BTC/USD')).toBe('BTC/USD');
    expect(p.capabilities.maxHistoryCandles).toBe(720);
  });

  it('parses recorded OHLC, with the running candle open, in a single request', async () => {
    const { p, calls } = provider([{ match: '/0/public/OHLC', body: ohlc }]);
    const candles = await p.getCandles('BTC/USD', '1h', { limit: 1000 });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).searchParams.get('interval')).toBe('60');
    expect(candles).toHaveLength(rows.length);
    const r = rows[0]!;
    expect(candles[0]).toEqual({
      time: (r[0] as number) * 1000,
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[6]),
      closed: true,
    });
    expect(candles.at(-1)!.closed).toBe(false);
    expect(candles.slice(0, -1).every((c) => c.closed)).toBe(true);
  });

  it('filters by range and limit locally', async () => {
    const { p } = provider([{ match: '/0/public/OHLC', body: ohlc }]);
    const from = lastOpen - 9 * HOUR;
    const candles = await p.getCandles('BTC/USD', '1h', { from, limit: 4 });
    expect(candles.map((c) => c.time)).toEqual([0, 1, 2, 3].map((i) => from + i * HOUR));
    const latest = await provider([{ match: '/0/public/OHLC', body: ohlc }]).p.getCandles('BTC/USD', '1h', { to: lastOpen - HOUR, limit: 3 });
    expect(latest.map((c) => c.time)).toEqual([lastOpen - 3 * HOUR, lastOpen - 2 * HOUR, lastOpen - HOUR]);
  });

  it('maps Kraken error arrays (HTTP 200) to typed errors', async () => {
    const { p } = provider([{ match: '/OHLC', body: fixture('kraken/error-unknown-pair.json') }]);
    const error = await p.getCandles('NOPE/USD', '1h').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ message: 'kraken: EQuery:Unknown asset pair', code: 'EQuery' });
    const limited = provider([{ match: '/OHLC', body: { error: ['EAPI:Rate limit exceeded'] } }]);
    await expect(limited.p.getCandles('BTC/USD', '1h')).rejects.toBeInstanceOf(RateLimitError);
  });

  it('rejects unsupported timeframes', async () => {
    const { p } = provider([]);
    await expect(p.getCandles('BTC/USD', '2h')).rejects.toBeInstanceOf(NotSupportedError);
    expect(() => p.streamCandles('BTC/USD', '2h')).toThrow(NotSupportedError);
  });

  it('reads the ticker as a quote', async () => {
    const t = fixture<{ result: Record<string, { a: string[]; b: string[]; c: string[] }> }>('kraken/ticker.json');
    const v = Object.values(t.result)[0]!;
    const { p } = provider([{ match: '/0/public/Ticker', body: t }]);
    expect(await p.getQuote('BTC/USD')).toMatchObject({
      ask: Number(v.a[0]),
      askSize: Number(v.a[2]),
      bid: Number(v.b[0]),
      bidSize: Number(v.b[2]),
      last: Number(v.c[0]),
      time: lastOpen + 30 * 60_000,
    });
  });

  it('subscribes over WebSocket v2 and streams recorded trades', async () => {
    const recorded = fixture<{ channel?: string; data?: Record<string, unknown>[] }[]>('kraken/ws-trade.json');
    const expected = recorded.filter((m) => m.channel === 'trade').flatMap((m) => m.data!);
    expect(expected.length).toBeGreaterThan(0);
    const { p } = provider([]);
    const stream = p.streamTrades('BTC/USD');
    const s = FakeSocket.last;
    expect(s.url).toBe('wss://ws.kraken.com/v2');
    s.open();
    expect(s.sent).toEqual([{ method: 'subscribe', params: { channel: 'trade', symbol: ['BTC/USD'], snapshot: false } }]);
    for (const m of recorded) s.receive(m);
    const trades = await take(stream, expected.length);
    expect(trades.map((t) => t.id)).toEqual(expected.map((d) => String(d.trade_id)));
    expect(trades[0]).toMatchObject({ price: expected[0]!.price, size: expected[0]!.qty, side: expected[0]!.side, time: Date.parse(String(expected[0]!.timestamp)) });
  });

  it('streams recorded OHLC updates', async () => {
    const recorded = fixture<{ channel?: string; data?: Record<string, unknown>[] }[]>('kraken/ws-ohlc-1m.json');
    const updates = recorded.filter((m) => m.channel === 'ohlc').flatMap((m) => m.data!);
    const { p } = provider([]);
    const stream = p.streamCandles('BTC/USD', '1m');
    FakeSocket.last.open();
    expect(FakeSocket.last.sent[0]).toMatchObject({ params: { channel: 'ohlc', interval: 1 } });
    for (const m of recorded) FakeSocket.last.receive(m);
    const candles = await take(stream, 1);
    expect(candles[0]).toMatchObject({ time: Date.parse(String(updates[0]!.interval_begin)), close: updates[0]!.close, closed: false });
    stream.close();
  });

  it('emits the previous candle as closed when a new interval begins', async () => {
    const { p } = provider([]);
    const stream = p.streamCandles('BTC/USD', '1m');
    FakeSocket.last.open();
    const bar = (begin: string, close: number) => ({
      channel: 'ohlc',
      type: 'update',
      data: [{ symbol: 'BTC/USD', open: 1, high: 2, low: 0.5, close, trades: 3, volume: 4, vwap: 1, interval_begin: begin, interval: 1 }],
    });
    FakeSocket.last.receive(bar('2026-12-01T10:00:00.000000000Z', 1.1));
    FakeSocket.last.receive(bar('2026-12-01T10:00:00.000000000Z', 1.2));
    FakeSocket.last.receive(bar('2026-12-01T10:01:00.000000000Z', 1.3));
    const candles = await take(stream, 4);
    expect(candles.map((c) => [c.close, c.closed])).toEqual([
      [1.1, false],
      [1.2, false],
      [1.2, true],
      [1.3, false],
    ]);
  });

  it('stops on a rejected subscription (recorded)', async () => {
    const { p } = provider([]);
    const stream = p.streamTrades('NOPE/USD');
    FakeSocket.last.open();
    for (const m of fixture<unknown[]>('kraken/ws-subscribe-error.json')) FakeSocket.last.receive(m);
    await expect(take(stream, 1)).rejects.toThrow('kraken: subscription rejected (Currency pair not supported NOPE/USD)');
  });
});
