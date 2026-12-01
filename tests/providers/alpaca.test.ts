import { beforeEach, describe, expect, it } from 'vitest';
import { AlpacaProvider, alpacaTimeframe, AuthenticationError, NotSupportedError, ProviderError } from '../../src/index.js';
import { FakeSocket, fixture, instantClock, mockFetch, take } from '../helpers.js';

const KEYS = { keyId: 'PKTEST', secretKey: 'secret-test' };

function provider(routes: Parameters<typeof mockFetch>[0], options: Record<string, unknown> = KEYS) {
  const m = mockFetch(routes);
  return { p: new AlpacaProvider({ fetch: m.fetch, clock: instantClock(Date.UTC(2026, 10, 25)), WebSocket: FakeSocket, ...options }), calls: m.calls };
}

const params = (url: string) => Object.fromEntries(new URL(url).searchParams);

beforeEach(() => FakeSocket.reset());

describe('alpacaTimeframe', () => {
  it.each([
    ['1m', '1Min'],
    ['15m', '15Min'],
    ['59m', '59Min'],
    ['1h', '1Hour'],
    ['4h', '4Hour'],
    ['1d', '1Day'],
    ['1w', '1Week'],
    ['1M', '1Month'],
    ['12M', '12Month'],
  ])('%s → %s', (tf, expected) => expect(alpacaTimeframe(tf)).toBe(expected));

  it.each(['60m', '24h', '2d', '2w', '5M', '1s'])('%s has no Alpaca equivalent', (tf) => expect(alpacaTimeframe(tf)).toBeUndefined());
});

describe('AlpacaProvider', () => {
  it('needs credentials before any request', async () => {
    const { p, calls } = provider([], { keyId: undefined, secretKey: undefined });
    const saved = { id: process.env.APCA_API_KEY_ID, secret: process.env.APCA_API_SECRET_KEY };
    delete process.env.APCA_API_KEY_ID;
    delete process.env.APCA_API_SECRET_KEY;
    try {
      const fresh = new AlpacaProvider({ fetch: async () => new Response('{}') });
      await expect(fresh.getQuote('AAPL')).rejects.toBeInstanceOf(AuthenticationError);
      expect(() => fresh.streamTrades('AAPL')).toThrow(/APCA_API_KEY_ID/);
    } finally {
      if (saved.id !== undefined) process.env.APCA_API_KEY_ID = saved.id;
      if (saved.secret !== undefined) process.env.APCA_API_SECRET_KEY = saved.secret;
    }
    void p;
    expect(calls).toHaveLength(0);
  });

  it('reads credentials from APCA_* environment variables', async () => {
    process.env.APCA_API_KEY_ID = 'PKENV';
    process.env.APCA_API_SECRET_KEY = 'env-secret';
    try {
      const m = mockFetch([{ match: '/snapshot', body: fixture('alpaca/snapshot.json') }]);
      await new AlpacaProvider({ fetch: m.fetch }).getQuote('AAPL');
      expect(m.calls[0]!.headers).toMatchObject({ 'apca-api-key-id': 'PKENV', 'apca-api-secret-key': 'env-secret' });
    } finally {
      delete process.env.APCA_API_KEY_ID;
      delete process.env.APCA_API_SECRET_KEY;
    }
  });

  it('only accepts stocks', () => {
    const { p } = provider([]);
    expect(p.nativeSymbol('aapl')).toBe('AAPL');
    expect(() => p.nativeSymbol('BTC/USD')).toThrow(NotSupportedError);
  });

  it('follows next_page_token and parses bars', async () => {
    const { p, calls } = provider([
      { match: '/v2/stocks/AAPL/bars', body: fixture('alpaca/bars-page1.json') },
      { match: '/v2/stocks/AAPL/bars', body: fixture('alpaca/bars-page2.json') },
    ]);
    const from = Date.UTC(2026, 10, 24, 14, 30);
    const candles = await p.getCandles('AAPL', '1h', { from, to: Date.UTC(2026, 10, 24, 21) });
    expect(candles).toHaveLength(3);
    expect(candles[0]).toEqual({ time: from, open: 231.1, high: 232.4, low: 230.8, close: 232.0, volume: 41250, closed: true });
    const first = params(calls[0]!.url);
    expect(first).toMatchObject({ timeframe: '1Hour', feed: 'iex', adjustment: 'raw', sort: 'asc', start: new Date(from).toISOString() });
    expect(params(calls[1]!.url).page_token).toBe('QUFQTHxNfDIwMjYtMTEtMjRUMTU6MzA6MDAuMDAwMDAwMDAwWg==');
    expect(calls[0]!.headers).toMatchObject({ 'apca-api-key-id': 'PKTEST', 'apca-api-secret-key': 'secret-test' });
  });

  it('asks for the latest bars in descending order when no `from` is given', async () => {
    const page = fixture<{ bars: unknown[] }>('alpaca/bars-page1.json');
    const { p, calls } = provider([{ match: '/bars', body: { ...page, bars: [...page.bars].reverse(), next_page_token: null } }]);
    const to = Date.UTC(2026, 10, 24, 21);
    const candles = await p.getCandles('AAPL', '1h', { to, limit: 2 });
    expect(candles.map((c) => c.close)).toEqual([232.0, 231.9]);
    const q = params(calls[0]!.url);
    expect(q).toMatchObject({ sort: 'desc', limit: '2', end: new Date(to).toISOString() });
    expect(Date.parse(q.start!)).toBeLessThan(to - 2 * 3_600_000);
  });

  it('handles an empty bars answer', async () => {
    const { p } = provider([{ match: '/bars', body: { bars: null, symbol: 'AAPL', next_page_token: null } }]);
    await expect(p.getCandles('AAPL', '1d', { from: '2026-11-22', to: '2026-11-23' })).resolves.toEqual([]);
  });

  it('maps 403 to AuthenticationError and 422 to ProviderError', async () => {
    const denied = provider([{ match: '/bars', status: 403, body: { message: 'forbidden' } }]);
    await expect(denied.p.getCandles('AAPL', '1d')).rejects.toBeInstanceOf(AuthenticationError);
    const invalid = provider([{ match: '/bars', status: 422, body: { message: 'invalid symbol: NOPE!' } }]);
    const error = await invalid.p.getCandles('AAPL', '1d').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ message: 'alpaca: invalid symbol: NOPE!', status: 422 });
  });

  it('builds a quote from the snapshot', async () => {
    const { p, calls } = provider([{ match: '/v2/stocks/AAPL/snapshot', body: fixture('alpaca/snapshot.json') }]);
    expect(await p.getQuote('AAPL')).toMatchObject({ bid: 233.1, bidSize: 3, ask: 233.15, askSize: 2, last: 233.12, time: Date.parse('2026-11-24T20:59:59.987Z') });
    expect(params(calls[0]!.url).feed).toBe('iex');
  });

  it('authenticates, subscribes and streams trades', async () => {
    const { p } = provider([]);
    const stream = p.streamTrades('AAPL');
    const s = FakeSocket.last;
    expect(s.url).toBe('wss://stream.data.alpaca.markets/v2/iex');
    s.open();
    const [connected, authenticated, subscription, trades] = fixture<unknown[]>('alpaca/ws-session.json');
    s.receive(connected);
    expect(s.sent).toEqual([{ action: 'auth', key: 'PKTEST', secret: 'secret-test' }]);
    s.receive(authenticated);
    expect(s.sent[1]).toEqual({ action: 'subscribe', trades: ['AAPL'] });
    s.receive(subscription);
    s.receive(trades);
    const got = await take(stream, 2);
    expect(got.map((t) => [t.id, t.price, t.size, t.time])).toEqual([
      ['52983525029461', 233.12, 100, Date.parse('2026-11-24T15:00:01.123Z')],
      ['52983525029462', 233.14, 50, Date.parse('2026-11-24T15:00:01.523Z')],
    ]);
  });

  it('streams minute bars as closed candles, and only 1m', async () => {
    const { p } = provider([]);
    expect(() => p.streamCandles('AAPL', '5m')).toThrow(NotSupportedError);
    const stream = p.streamCandles('AAPL', '1m');
    const s = FakeSocket.last;
    s.open();
    const session = fixture<unknown[]>('alpaca/ws-session.json');
    s.receive(session[0]);
    s.receive(session[1]);
    expect(s.sent[1]).toEqual({ action: 'subscribe', bars: ['AAPL'] });
    s.receive(session[4]);
    expect(await take(stream, 1)).toEqual([{ time: Date.parse('2026-11-24T15:00:00Z'), open: 233.0, high: 233.2, low: 232.9, close: 233.14, volume: 5120, closed: true }]);
  });

  it('stops on auth failure and connection limit', async () => {
    const { p } = provider([]);
    const stream = p.streamTrades('AAPL');
    FakeSocket.last.open();
    FakeSocket.last.receive([{ T: 'error', code: 402, msg: 'auth failed' }]);
    await expect(take(stream, 1)).rejects.toBeInstanceOf(AuthenticationError);
    const second = p.streamTrades('AAPL');
    FakeSocket.last.open();
    FakeSocket.last.receive([{ T: 'error', code: 406, msg: 'connection limit exceeded' }]);
    await expect(take(second, 1)).rejects.toThrow('alpaca: connection limit exceeded (code 406)');
  });
});
