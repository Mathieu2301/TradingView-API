import { beforeEach, describe, expect, it } from 'vitest';
import { BinanceProvider, NotSupportedError, ProviderError, RateLimitError, type Candle } from '../../src/index.js';
import { FakeSocket, fixture, instantClock, mockFetch, take } from '../helpers.js';

const klines = fixture<unknown[][]>('binance/klines-1h.json');
const FROM = Date.UTC(2026, 10, 20);
const HOUR = 3_600_000;

function provider(routes: Parameters<typeof mockFetch>[0], now = Date.UTC(2026, 11, 1)) {
  const m = mockFetch(routes);
  const clock = instantClock(now);
  return { p: new BinanceProvider({ fetch: m.fetch, clock, WebSocket: FakeSocket }), calls: m.calls, clock };
}

function query(url: string) {
  return Object.fromEntries(new URL(url).searchParams);
}

beforeEach(() => FakeSocket.reset());

describe('BinanceProvider', () => {
  it('maps instruments to Binance symbols', () => {
    const { p } = provider([]);
    expect(p.nativeSymbol('BTC/USDT')).toBe('BTCUSDT');
    expect(p.nativeSymbol({ symbol: 'X', base: 'X', quote: 'Y', assetClass: 'crypto', native: 'CUSTOM' })).toBe('CUSTOM');
    expect(() => p.nativeSymbol('AAPL')).toThrow(NotSupportedError);
  });

  it('parses recorded klines into ascending closed candles', async () => {
    const { p, calls } = provider([{ match: '/api/v3/klines', body: klines }]);
    const candles = await p.getCandles('BTC/USDT', '1h', { from: FROM, to: FROM + 47 * HOUR });
    expect(candles).toHaveLength(48);
    expect(candles[0]).toEqual({
      time: FROM,
      open: Number(klines[0]![1]),
      high: Number(klines[0]![2]),
      low: Number(klines[0]![3]),
      close: Number(klines[0]![4]),
      volume: Number(klines[0]![5]),
      closed: true,
    });
    for (let i = 1; i < candles.length; i++) expect(candles[i]!.time - candles[i - 1]!.time).toBe(HOUR);
    for (const c of candles) {
      expect(c.high).toBeGreaterThanOrEqual(Math.max(c.open, c.close));
      expect(c.low).toBeLessThanOrEqual(Math.min(c.open, c.close));
    }
    expect(query(calls[0]!.url)).toEqual({ symbol: 'BTCUSDT', interval: '1h', startTime: String(FROM), endTime: String(FROM + 47 * HOUR), limit: '1000' });
  });

  it('pages forward from `from` in pages of 1000 and stops at the limit', async () => {
    const MIN = 60_000;
    const row = (t: number) => [t, '1', '2', '0.5', '1.5', '10', t + MIN - 1, '15', 3, '5', '7', '0'];
    const page1 = Array.from({ length: 1000 }, (_, i) => row(FROM + i * MIN));
    const page2 = Array.from({ length: 500 }, (_, i) => row(FROM + (1000 + i) * MIN));
    const { p, calls } = provider([
      { match: '/api/v3/klines', body: page1 },
      { match: '/api/v3/klines', body: page2 },
    ]);
    const candles = await p.getCandles('BTC/USDT', '1m', { from: FROM, limit: 1500 });
    expect(candles).toHaveLength(1500);
    expect(calls).toHaveLength(2);
    expect(query(calls[0]!.url).limit).toBe('1000');
    expect(query(calls[1]!.url)).toMatchObject({ startTime: String(FROM + 999 * MIN + 1), limit: '500' });
    expect(candles.at(-1)!.time).toBe(FROM + 1499 * MIN);
  });

  it('stops after a short page (no more data)', async () => {
    const { p, calls } = provider([{ match: '/api/v3/klines', body: klines.slice(0, 20) }]);
    const candles = await p.getCandles('BTC/USDT', '1h', { from: FROM });
    expect(candles).toHaveLength(20);
    expect(calls).toHaveLength(1);
  });

  it('pages backward from `to` when no `from` is given', async () => {
    const { p, calls } = provider([{ match: '/api/v3/klines', body: klines.slice(-10) }]);
    const candles = await p.getCandles('BTC/USDT', '1h', { to: FROM + 47 * HOUR, limit: 10 });
    expect(candles.map((c) => c.time)).toEqual(klines.slice(-10).map((r) => r[0]));
    expect(query(calls[0]!.url)).toMatchObject({ endTime: String(FROM + 47 * HOUR), limit: '10' });
    expect(query(calls[0]!.url).startTime).toBeUndefined();
  });

  it('marks the running candle as open', async () => {
    const lastOpen = FROM + 47 * HOUR;
    const { p } = provider([{ match: '/api/v3/klines', body: klines.slice(-2) }], lastOpen + 10 * 60_000);
    const candles = await p.getCandles('BTC/USDT', '1h', { limit: 2 });
    expect(candles.map((c: Candle) => c.closed)).toEqual([true, false]);
  });

  it('rejects unsupported timeframes before any request', async () => {
    const { p, calls } = provider([]);
    await expect(p.getCandles('BTC/USDT', '7m')).rejects.toBeInstanceOf(NotSupportedError);
    expect(calls).toHaveLength(0);
  });

  it('turns Binance errors into ProviderError with the code', async () => {
    const { p } = provider([{ match: '/api/v3/klines', status: 400, body: fixture('binance/error-invalid-symbol.json') }]);
    const error = await p.getCandles('NOPE/USDT', '1h').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ message: 'binance: Invalid symbol.', code: '-1121', status: 400, provider: 'binance' });
  });

  it('does not retry an IP ban (418)', async () => {
    const { p, calls } = provider([{ match: '/api/v3/klines', status: 418, body: { code: -1003, msg: 'banned' }, headers: { 'retry-after': '120' }, repeat: true }]);
    const error = await p.getCandles('BTC/USDT', '1h').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect(calls).toHaveLength(1);
  });

  it('retries a 429 after Retry-After', async () => {
    const { p, calls, clock } = provider([
      { match: '/api/v3/klines', status: 429, body: { code: -1003, msg: 'Too many requests' }, headers: { 'retry-after': '7' } },
      { match: '/api/v3/klines', body: klines.slice(0, 1) },
    ]);
    await expect(p.getCandles('BTC/USDT', '1h', { limit: 1 })).resolves.toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(clock.slept).toContain(7000);
  });

  it('reads the 24h ticker as a quote', async () => {
    const t = fixture<Record<string, string | number>>('binance/ticker-24hr.json');
    const { p } = provider([{ match: '/api/v3/ticker/24hr', body: t }]);
    const q = await p.getQuote('BTC/USDT');
    expect(q).toMatchObject({
      time: t.closeTime,
      bid: Number(t.bidPrice),
      ask: Number(t.askPrice),
      bidSize: Number(t.bidQty),
      askSize: Number(t.askQty),
      last: Number(t.lastPrice),
    });
    expect(q.instrument.symbol).toBe('BTC/USDT');
    expect(q.ask).toBeGreaterThanOrEqual(q.bid);
  });

  it('streams recorded trades with the aggressor side', async () => {
    const { p } = provider([]);
    const stream = p.streamTrades('BTC/USDT');
    const s = FakeSocket.last;
    expect(s.url).toBe('wss://stream.binance.com:9443/ws/btcusdt@trade');
    s.open();
    const recorded = fixture<Record<string, unknown>[]>('binance/ws-trade.json');
    for (const m of recorded) s.receive(m);
    const trades = await take(stream, recorded.length);
    expect(trades).toHaveLength(recorded.length);
    expect(trades[0]).toEqual({
      instrument: expect.objectContaining({ symbol: 'BTC/USDT' }),
      id: String(recorded[0]!.t),
      time: recorded[0]!.T,
      price: Number(recorded[0]!.p),
      size: Number(recorded[0]!.q),
      side: recorded[0]!.m ? 'sell' : 'buy',
    });
    expect(stream.closed).toBe(true);
  });

  it('streams recorded klines', async () => {
    const { p } = provider([]);
    const stream = p.streamCandles('BTC/USDT', '1m');
    expect(FakeSocket.last.url).toBe('wss://stream.binance.com:9443/ws/btcusdt@kline_1m');
    FakeSocket.last.open();
    const recorded = fixture<{ k: Record<string, unknown> }[]>('binance/ws-kline-1m.json');
    for (const m of recorded) FakeSocket.last.receive(m);
    const candles = await take(stream, recorded.length);
    expect(candles.map((c) => c.close)).toEqual(recorded.map((m) => Number(m.k.c)));
    expect(candles.every((c) => c.closed === false || c.closed === true)).toBe(true);
  });

  it('stops a stream on a Binance error message', async () => {
    const { p } = provider([]);
    const stream = p.streamTrades('BTC/USDT');
    FakeSocket.last.open();
    FakeSocket.last.receive({ code: 2, msg: 'Invalid request' });
    await expect(take(stream, 1)).rejects.toThrow('binance: Invalid request');
  });

  it('supports a regional endpoint', () => {
    const p = new BinanceProvider({ wsUrl: 'wss://stream.binance.us:9443/', WebSocket: FakeSocket });
    p.streamTrades('BTC/USD').close();
    expect(FakeSocket.last.url).toBe('wss://stream.binance.us:9443/ws/btcusd@trade');
  });
});
