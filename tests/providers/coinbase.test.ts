import { beforeEach, describe, expect, it } from 'vitest';
import { CoinbaseProvider, NotSupportedError, ProviderError } from '../../src/index.js';
import { FakeSocket, fixture, instantClock, mockFetch, take } from '../helpers.js';

const rows = fixture<number[][]>('coinbase/candles-1h.json');
const FROM = Date.UTC(2026, 10, 20);
const HOUR = 3_600_000;

function provider(routes: Parameters<typeof mockFetch>[0]) {
  const m = mockFetch(routes);
  return { p: new CoinbaseProvider({ fetch: m.fetch, clock: instantClock(), WebSocket: FakeSocket }), calls: m.calls };
}

const params = (url: string) => Object.fromEntries(new URL(url).searchParams);

beforeEach(() => FakeSocket.reset());

describe('CoinbaseProvider', () => {
  it('maps instruments to product ids', () => {
    const { p } = provider([]);
    expect(p.nativeSymbol('btc/usd')).toBe('BTC-USD');
    expect(() => p.nativeSymbol('AAPL')).toThrow(NotSupportedError);
  });

  it('parses recorded candles (newest first, low/high/open/close order) into ascending candles', async () => {
    const { p, calls } = provider([{ match: '/products/BTC-USD/candles', body: rows }]);
    const candles = await p.getCandles('BTC/USD', '1h', { from: FROM, to: FROM + 47 * HOUR });
    expect(candles).toHaveLength(rows.length);
    const oldest = rows[rows.length - 1]!;
    expect(candles[0]).toEqual({ time: oldest[0]! * 1000, low: oldest[1], high: oldest[2], open: oldest[3], close: oldest[4], volume: oldest[5], closed: true });
    for (let i = 1; i < candles.length; i++) expect(candles[i]!.time).toBeGreaterThan(candles[i - 1]!.time);
    expect(params(calls[0]!.url)).toEqual({ granularity: '3600', start: new Date(FROM).toISOString(), end: new Date(FROM + 47 * HOUR).toISOString() });
  });

  it('pages backward in windows of at most 300 candles', async () => {
    const to = FROM + 47 * HOUR;
    const { p, calls } = provider([
      { match: '/candles', body: rows.slice(0, 20) },
      { match: '/candles', body: rows.slice(20) },
    ]);
    const candles = await p.getCandles('BTC/USD', '1h', { to, limit: 48 });
    expect(candles).toHaveLength(48);
    const first = params(calls[0]!.url);
    expect(Date.parse(first.end!) - Date.parse(first.start!)).toBe(47 * HOUR);
    for (const call of calls) {
      const q = params(call.url);
      expect((Date.parse(q.end!) - Date.parse(q.start!)) / HOUR + 1).toBeLessThanOrEqual(300);
    }
  });

  it('skips empty windows when paging forward', async () => {
    const { p, calls } = provider([
      { match: '/candles', body: [] },
      { match: '/candles', body: rows.slice(-3) },
    ]);
    const from = rows[rows.length - 1]![0]! * 1000 - 300 * HOUR;
    const candles = await p.getCandles('BTC/USD', '1h', { from, to: FROM + 47 * HOUR, limit: 3 });
    expect(candles).toHaveLength(3);
    expect(calls).toHaveLength(2);
  });

  it('rejects timeframes Coinbase does not serve', async () => {
    const { p } = provider([]);
    await expect(p.getCandles('BTC/USD', '4h')).rejects.toBeInstanceOf(NotSupportedError);
  });

  it('turns error bodies into ProviderError', async () => {
    const { p } = provider([{ match: '/candles', status: 404, body: fixture('coinbase/error-not-found.json') }]);
    const error = await p.getCandles('NOPE/USD', '1h').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ message: 'coinbase: NotFound', status: 404, provider: 'coinbase' });
  });

  it('builds a quote from the level-1 book and the ticker', async () => {
    const book = fixture<{ bids: string[][]; asks: string[][]; time: string }>('coinbase/book-level1.json');
    const ticker = fixture<{ price: string }>('coinbase/ticker.json');
    const { p } = provider([
      { match: '/book', body: book },
      { match: '/ticker', body: ticker },
    ]);
    const q = await p.getQuote('BTC/USD');
    expect(q).toMatchObject({
      bid: Number(book.bids[0]![0]),
      bidSize: Number(book.bids[0]![1]),
      ask: Number(book.asks[0]![0]),
      askSize: Number(book.asks[0]![1]),
      last: Number(ticker.price),
      time: Date.parse(book.time),
    });
  });

  it('subscribes to matches and streams recorded trades (skipping last_match)', async () => {
    const { p } = provider([]);
    const recorded = fixture<Record<string, unknown>[]>('coinbase/ws-matches.json');
    const matches = recorded.filter((m) => m.type === 'match');
    expect(matches.length).toBeGreaterThan(0);
    const stream = p.streamTrades('BTC/USD');
    const s = FakeSocket.last;
    expect(s.url).toBe('wss://ws-feed.exchange.coinbase.com');
    s.open();
    expect(s.sent).toEqual([{ type: 'subscribe', product_ids: ['BTC-USD'], channels: ['matches', 'heartbeat'] }]);
    for (const m of recorded) s.receive(m);
    const trades = await take(stream, matches.length);
    expect(trades.map((t) => t.id)).toEqual(matches.map((m) => String(m.trade_id)));
    expect(trades[0]).toMatchObject({
      price: Number(matches[0]!.price),
      size: Number(matches[0]!.size),
      time: Date.parse(String(matches[0]!.time)),
      side: matches[0]!.side === 'buy' ? 'sell' : 'buy',
    });
  });

  it('builds candles from the trade feed and closes them on heartbeat', async () => {
    const { p } = provider([]);
    const stream = p.streamCandles('BTC/USD', '1m');
    const s = FakeSocket.last;
    s.open();
    const t0 = Date.UTC(2026, 11, 1, 10, 0);
    const match = (id: number, ms: number, price: string, size: string) => ({
      type: 'match', trade_id: id, side: 'sell', size, price, product_id: 'BTC-USD', time: new Date(t0 + ms).toISOString(),
    });
    s.receive(match(1, 1000, '100', '1'));
    s.receive(match(2, 2000, '101', '2'));
    s.receive({ type: 'heartbeat', product_id: 'BTC-USD', time: new Date(t0 + 61_000).toISOString() });
    const candles = await take(stream, 3);
    expect(candles[2]).toEqual({ time: t0, open: 100, high: 101, low: 100, close: 101, volume: 3, closed: true });
  });

  it('stops on a subscription error', async () => {
    const { p } = provider([]);
    const stream = p.streamTrades('NOPE/USD');
    FakeSocket.last.open();
    FakeSocket.last.receive({ type: 'error', message: 'Failed to subscribe', reason: 'NOPE-USD is not a valid product' });
    await expect(take(stream, 1)).rejects.toThrow('coinbase: Failed to subscribe (NOPE-USD is not a valid product)');
  });
});
