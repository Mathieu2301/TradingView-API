import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  alpacaFills,
  AuthenticationError,
  binanceConvertFills,
  binanceFills,
  binanceSignature,
  coinbaseFills,
  coinbaseSignature,
  importFills,
  InvalidArgumentError,
  krakenFills,
  krakenSignature,
  parseVenueSymbol,
} from '../../src/index.js';
import { fixture, instantClock, mockFetch } from '../helpers.js';

const NOW = Date.UTC(2026, 11, 1);
const clock = () => instantClock(NOW);

describe('signatures (worked examples of the official docs)', () => {
  it('Binance HMAC-SHA256', async () => {
    const secret = 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j';
    const query = 'symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559';
    expect(await binanceSignature(secret, query)).toBe('c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71');
  });

  it('Kraken HMAC-SHA512 over path + SHA256(nonce + body)', async () => {
    const secret = 'kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==';
    const body = 'nonce=1616492376594&ordertype=limit&pair=XBTUSD&price=37500&type=buy&volume=1.25';
    expect(await krakenSignature(secret, '/0/private/AddOrder', '1616492376594', body)).toBe(
      '4/dpxb3iT4tp/ZCVEwSnEsLxx0bqyhLpdfOpc6fn7OR8+UClSV5n9E6aSS8MPtnRfp32bAb0nmbRn6H8ndwLUQ==',
    );
  });

  it('Coinbase HMAC-SHA256 matches an independent implementation', async () => {
    const secret = Buffer.from('a coinbase exchange secret').toString('base64');
    const expected = createHmac('sha256', Buffer.from(secret, 'base64')).update('1700000000GET/fills?product_id=BTC-USD').digest('base64');
    expect(await coinbaseSignature(secret, '1700000000', 'get', '/fills?product_id=BTC-USD')).toBe(expected);
  });
});

describe('parseVenueSymbol', () => {
  it('splits venue symbols', () => {
    expect(parseVenueSymbol('BTC-USD').symbol).toBe('BTC/USD');
    expect(parseVenueSymbol('BNBBTC').symbol).toBe('BNB/BTC');
    expect(parseVenueSymbol('ETHUSDT').symbol).toBe('ETH/USDT');
    expect(parseVenueSymbol('XXBTZUSD', { kraken: true }).symbol).toBe('BTC/USD');
    expect(parseVenueSymbol('XETHZEUR', { kraken: true }).symbol).toBe('ETH/EUR');
    expect(parseVenueSymbol('SOLUSD', { kraken: true }).symbol).toBe('SOL/USD');
    expect(parseVenueSymbol('XBTUSDT', { kraken: true }).symbol).toBe('BTC/USDT');
    expect(parseVenueSymbol('AAPL', { assetClass: 'stock' })).toMatchObject({ symbol: 'AAPL', assetClass: 'stock' });
    expect(parseVenueSymbol('AAPL').assetClass).toBe('stock');
    expect(() => parseVenueSymbol('FOOBAR', { assetClass: 'crypto' })).toThrow(InvalidArgumentError);
  });
});

describe('binanceFills', () => {
  const opts = { apiKey: 'k', apiSecret: 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j' };

  it('signs myTrades and normalizes the documented example', async () => {
    const m = mockFetch([{ match: '/api/v3/myTrades', body: fixture('history/binance-mytrades.json') }]);
    const fills = await binanceFills({ ...opts, instruments: ['BNB/BTC'], fetch: m.fetch, clock: clock() });
    expect(fills).toEqual([
      {
        provider: 'binance',
        instrument: expect.objectContaining({ symbol: 'BNB/BTC' }),
        time: 1499865549590,
        side: 'buy',
        price: 4.000001,
        size: 12,
        fee: 10.1,
        feeAsset: 'BNB',
        id: '28457',
        orderId: '100234',
        liquidity: 'taker',
      },
    ]);
    const call = m.calls[0]!;
    expect(call.headers['x-mbx-apikey']).toBe('k');
    const url = new URL(call.url);
    expect(url.searchParams.get('symbol')).toBe('BNBBTC');
    expect(url.searchParams.get('fromId')).toBe('0');
    expect(url.searchParams.get('timestamp')).toBe(String(NOW));
    const signed = call.url.split('?')[1]!.replace(/&signature=.*$/, '');
    expect(url.searchParams.get('signature')).toBe(createHmac('sha256', opts.apiSecret).update(signed).digest('hex'));
  });

  it('pages by trade id and filters the range', async () => {
    const page = Array.from({ length: 1000 }, (_, i) => ({ id: i, orderId: i, price: '1', qty: '1', commission: '0', commissionAsset: 'USDT', time: Date.UTC(2026, 0, 1) + i, isBuyer: i % 2 === 0, isMaker: true }));
    const m = mockFetch([
      { match: 'fromId=0', body: page },
      { match: 'fromId=1000', body: [{ ...page[0], id: 1000, time: Date.UTC(2026, 5, 1) }] },
    ]);
    const fills = await binanceFills({ ...opts, instruments: ['ETH/USDT'], from: Date.UTC(2026, 0, 1) + 500, fetch: m.fetch, clock: clock() });
    expect(m.calls).toHaveLength(2);
    expect(fills).toHaveLength(501);
    expect(fills[0]!.id).toBe('500');
  });

  it('needs keys and maps rejected keys', async () => {
    await expect(binanceFills({ instruments: ['BTC/USDT'], apiKey: 'k', fetch: mockFetch([]).fetch })).rejects.toThrow(/BINANCE_API_SECRET/);
    const m = mockFetch([{ match: 'myTrades', status: 401, body: { code: -2015, msg: 'Invalid API-key, IP, or permissions for action.' } }]);
    await expect(binanceFills({ ...opts, instruments: ['BTC/USDT'], fetch: m.fetch, clock: clock() })).rejects.toBeInstanceOf(AuthenticationError);
  });
});

describe('binanceConvertFills', () => {
  const opts = { apiKey: 'k', apiSecret: 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j' };
  const DAY = 86_400_000;
  const row = (over: Record<string, unknown>) => ({
    quoteId: 'q',
    orderId: 1,
    orderStatus: 'SUCCESS',
    fromAsset: 'USDT',
    fromAmount: '100',
    toAsset: 'BTC',
    toAmount: '0.001',
    ratio: '0.00001',
    inverseRatio: '100000',
    createTime: Date.UTC(2026, 0, 2),
    ...over,
  });
  const page = (list: unknown[], moreData = false) => ({ list, startTime: 0, endTime: 0, limit: 1000, moreData });
  const params = (url: string) => new URL(url).searchParams;

  it('signs tradeFlow and maps the documented example to a buy', async () => {
    const m = mockFetch([{ match: 'convert/tradeFlow', body: fixture('history/binance-convert-tradeflow.json') }]);
    const from = Date.UTC(2021, 5, 1);
    const fills = await binanceConvertFills({ ...opts, from, to: from + 29 * DAY, fetch: m.fetch, clock: clock() });
    expect(fills).toHaveLength(1);
    const f = fills[0]!;
    expect(f).toMatchObject({ provider: 'binance-convert', side: 'buy', size: 0.06154036, fee: 0, time: 1624248872184, id: 'f3b91c525b2644c7bc1e1cd31b6e1aa6' });
    expect(f.instrument).toMatchObject({ symbol: 'BNB/USDT', assetClass: 'crypto' });
    expect(f.price).toBeCloseTo(324.99, 2);
    expect(f.orderId).toBeUndefined(); // int64 past 2^53: not exact once parsed
    const call = m.calls[0]!;
    expect(call.headers['x-mbx-apikey']).toBe('k');
    const q = params(call.url);
    expect(q.get('startTime')).toBe(String(from));
    expect(q.get('endTime')).toBe(String(from + 29 * DAY));
    expect(q.get('limit')).toBe('1000');
    const signed = call.url.split('?')[1]!.replace(/&signature=.*$/, '');
    expect(q.get('signature')).toBe(createHmac('sha256', opts.apiSecret).update(signed).digest('hex'));
  });

  it('walks the range in windows of at most 30 days', async () => {
    const m = mockFetch([{ match: 'convert/tradeFlow', body: page([]), repeat: true }]);
    const from = Date.UTC(2026, 0, 1);
    const to = Date.UTC(2026, 2, 15);
    await binanceConvertFills({ ...opts, from, to, fetch: m.fetch, clock: clock() });
    const windows = m.calls.map((c) => [Number(params(c.url).get('startTime')), Number(params(c.url).get('endTime'))] as const);
    expect(windows).toHaveLength(3);
    expect(windows[0]![0]).toBe(from);
    expect(windows.at(-1)![1]).toBe(to);
    for (const [i, [s, e]] of windows.entries()) {
      expect(e - s).toBeLessThan(30 * DAY);
      if (i > 0) expect(s).toBe(windows[i - 1]![1] + 1);
    }
  });

  it('starts in 2019 by default', async () => {
    const m = mockFetch([{ match: 'convert/tradeFlow', body: page([]), repeat: true }]);
    await binanceConvertFills({ ...opts, fetch: m.fetch, clock: clock() });
    expect(params(m.calls[0]!.url).get('startTime')).toBe(String(Date.UTC(2019, 0, 1)));
    expect(m.calls).toHaveLength(Math.ceil((NOW - Date.UTC(2019, 0, 1) + 1) / (30 * DAY)));
  });

  it('keeps completed conversions only, once, inside the range', async () => {
    const from = Date.UTC(2026, 0, 1);
    const m = mockFetch([
      {
        match: 'convert/tradeFlow',
        body: page([
          row({ quoteId: 'ok' }),
          row({ quoteId: 'ok' }),
          row({ quoteId: 'pending', orderStatus: 'PROCESS' }),
          row({ quoteId: 'failed', orderStatus: 'FAIL' }),
          row({ quoteId: 'early', createTime: from - 1 }),
        ]),
      },
    ]);
    const fills = await binanceConvertFills({ ...opts, from, to: from + DAY * 10, fetch: m.fetch, clock: clock() });
    expect(fills.map((f) => f.id)).toEqual(['ok']);
    expect(fills[0]).toMatchObject({ side: 'buy', size: 0.001, price: 100000, orderId: '1' });
  });

  it('splits a window that holds more than one page', async () => {
    const from = Date.UTC(2026, 0, 1);
    const to = from + 10 * DAY;
    const mid = from + 5 * DAY;
    const m = mockFetch([
      { match: `startTime=${from}&endTime=${to}`, body: page([row({ quoteId: 'a' })], true) },
      { match: `startTime=${from}&endTime=${mid}`, body: page([row({ quoteId: 'a', createTime: from + DAY })]) },
      { match: `startTime=${mid + 1}&endTime=${to}`, body: page([row({ quoteId: 'b', createTime: from + 6 * DAY })]) },
    ]);
    const fills = await binanceConvertFills({ ...opts, from, to, fetch: m.fetch, clock: clock() });
    expect(m.calls).toHaveLength(3);
    expect(fills.map((f) => f.id)).toEqual(['a', 'b']);
  });

  it('orients conversions on a quote currency or on the given pairs', async () => {
    const list = [
      row({ quoteId: 'sell', fromAsset: 'BTC', fromAmount: '0.5', toAsset: 'USDT', toAmount: '50000' }),
      row({ quoteId: 'alt', fromAsset: 'SOL', fromAmount: '10', toAsset: 'ADA', toAmount: '4000', createTime: Date.UTC(2026, 0, 3) }),
    ];
    const range = { from: Date.UTC(2026, 0, 1), to: Date.UTC(2026, 0, 20) };
    const auto = await binanceConvertFills({ ...opts, ...range, fetch: mockFetch([{ match: 'tradeFlow', body: page(list) }]).fetch, clock: clock() });
    expect(auto[0]).toMatchObject({ id: 'sell', side: 'sell', size: 0.5, price: 100000, instrument: expect.objectContaining({ symbol: 'BTC/USDT' }) });
    expect(auto[1]).toMatchObject({ id: 'alt', side: 'buy', size: 4000, price: 0.0025, instrument: expect.objectContaining({ symbol: 'ADA/SOL' }) });

    const custom = await binanceConvertFills({ ...opts, ...range, quoteAssets: ['ADA'], fetch: mockFetch([{ match: 'tradeFlow', body: page(list) }]).fetch, clock: clock() });
    expect(custom[1]).toMatchObject({ side: 'sell', size: 10, price: 400, instrument: expect.objectContaining({ symbol: 'SOL/ADA' }) });

    const only = await binanceConvertFills({ ...opts, ...range, instruments: ['USDT/BTC'], fetch: mockFetch([{ match: 'tradeFlow', body: page(list) }]).fetch, clock: clock() });
    expect(only).toHaveLength(1);
    expect(only[0]).toMatchObject({ side: 'buy', size: 50000, price: 0.00001, instrument: expect.objectContaining({ symbol: 'USDT/BTC' }) });
  });

  it('rejects unexpected payloads and refused keys', async () => {
    const range = { from: Date.UTC(2026, 0, 1), to: Date.UTC(2026, 0, 2) };
    await expect(binanceConvertFills({ ...opts, ...range, fetch: mockFetch([{ match: 'tradeFlow', body: [] }]).fetch, clock: clock() })).rejects.toThrow(/unexpected tradeFlow payload/);
    const m = mockFetch([{ match: 'tradeFlow', status: 401, body: { code: -2015, msg: 'Invalid API-key, IP, or permissions for action.' } }]);
    await expect(binanceConvertFills({ ...opts, ...range, fetch: m.fetch, clock: clock() })).rejects.toBeInstanceOf(AuthenticationError);
  });
});

describe('coinbaseFills', () => {
  const secret = Buffer.from('secret').toString('base64');
  const opts = { apiKey: 'key', apiSecret: secret, passphrase: 'pass' };

  it('signs with CB-ACCESS headers and normalizes the documented example', async () => {
    const m = mockFetch([{ match: '/fills', body: fixture('history/coinbase-fills.json') }]);
    const [fill] = await coinbaseFills({ ...opts, instruments: ['BTC/USD'], fetch: m.fetch, clock: clock() });
    expect(fill).toMatchObject({ provider: 'coinbase', side: 'sell', price: 8087.38, size: 0.006018, fee: 0.2433492642, feeAsset: 'USD', id: '78098253', liquidity: 'taker' });
    expect(fill!.instrument.symbol).toBe('BTC/USD');
    expect(fill!.time).toBe(Date.parse('2019-11-21T01:38:23.878Z'));
    const { headers, url } = m.calls[0]!;
    const u = new URL(url);
    const ts = headers['cb-access-timestamp']!;
    expect(ts).toBe(String(NOW / 1000));
    expect(headers['cb-access-key']).toBe('key');
    expect(headers['cb-access-passphrase']).toBe('pass');
    expect(headers['cb-access-sign']).toBe(createHmac('sha256', Buffer.from(secret, 'base64')).update(`${ts}GET${u.pathname}${u.search}`).digest('base64'));
  });

  it('follows the CB-AFTER cursor to older pages and stops before the range', async () => {
    const row = (id: number, time: string) => ({ trade_id: id, product_id: 'ETH-USD', order_id: 'o', price: '2000', size: '1', fee: '1', side: 'buy', created_at: time });
    const newer = Array.from({ length: 100 }, (_, i) => row(500 - i, '2026-06-01T00:00:00Z'));
    const m = mockFetch([
      { match: /fills\?product_id=ETH-USD&limit=100$/, body: newer, headers: { 'cb-after': '401' } },
      { match: 'after=401', body: [row(400, '2026-05-01T00:00:00Z'), row(399, '2025-01-01T00:00:00Z')], headers: { 'cb-after': '399' } },
    ]);
    const fills = await coinbaseFills({ ...opts, instruments: ['ETH/USD'], from: '2026-01-01', fetch: m.fetch, clock: clock() });
    expect(m.calls).toHaveLength(2);
    expect(fills).toHaveLength(101);
    expect(fills[0]!.id).toBe('400');
  });
});

describe('krakenFills', () => {
  const secret = 'kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==';
  const opts = { apiKey: 'key', apiSecret: secret };

  it('POSTs a signed form and normalizes the documented example', async () => {
    const m = mockFetch([{ match: '/0/private/TradesHistory', body: fixture('history/kraken-trades-history.json') }]);
    const fills = await krakenFills({ ...opts, fetch: m.fetch, clock: clock() });
    expect(fills.map((f) => f.id)).toEqual(['TCWJEG-FL4SZ-3FKGH6', 'THVRQM-33VKH-UCI7BS']);
    expect(fills[1]).toMatchObject({ provider: 'kraken', side: 'buy', price: 30010, size: 0.02, fee: 0, feeAsset: 'USD', orderId: 'OQCLML-BW3P3-BUCMWZ', liquidity: 'maker', time: 1688667796880 });
    expect(fills[1]!.instrument.symbol).toBe('BTC/USD');
    const call = m.calls[0]!;
    expect(call.method).toBe('POST');
    expect(call.headers['content-type']).toBe('application/x-www-form-urlencoded');
    const body = new URLSearchParams(call.body);
    expect(body.get('with_cursor')).toBe('true');
    expect(body.get('limit')).toBe('100');
    const nonce = body.get('nonce')!;
    const digest = createHash('sha256').update(nonce + call.body).digest();
    const expected = createHmac('sha512', Buffer.from(secret, 'base64')).update(Buffer.concat([Buffer.from('/0/private/TradesHistory'), digest])).digest('base64');
    expect(call.headers['api-sign']).toBe(expected);
    expect(call.headers['api-key']).toBe('key');
  });

  it('follows cursor.next with increasing nonces', async () => {
    const page = fixture<{ result: Record<string, unknown> }>('history/kraken-trades-history.json');
    const m = mockFetch([
      { match: 'TradesHistory', body: { error: [], result: { ...page.result, cursor: { next: 'abc' } } } },
      { match: 'TradesHistory', body: { error: [], result: { trades: {}, cursor: null } } },
    ]);
    await krakenFills({ ...opts, fetch: m.fetch, clock: clock() });
    expect(m.calls).toHaveLength(2);
    const [a, b] = m.calls.map((c) => new URLSearchParams(c.body));
    expect(b!.get('cursor')).toBe('abc');
    expect(Number(b!.get('nonce'))).toBeGreaterThan(Number(a!.get('nonce')));
  });

  it('maps key errors', async () => {
    const m = mockFetch([{ match: 'TradesHistory', body: { error: ['EAPI:Invalid key'] } }]);
    await expect(krakenFills({ ...opts, fetch: m.fetch, clock: clock() })).rejects.toBeInstanceOf(AuthenticationError);
  });
});

describe('alpacaFills', () => {
  const opts = { keyId: 'id', secretKey: 'secret' };

  it('reads FILL activities oldest first with page_token', async () => {
    const docs = fixture<Record<string, unknown>[]>('history/alpaca-fills.json');
    const full = Array.from({ length: 100 }, (_, i) => ({ ...docs[0], id: `p1-${i}` }));
    const m = mockFetch([
      { match: /activities\/FILL\?direction=asc&page_size=100&until=/, body: full },
      { match: 'page_token=p1-99', body: [docs[1], { ...docs[1], id: 'short', side: 'sell_short', symbol: 'BTCUSD', qty: '0.5', price: '40000' }] },
    ]);
    const fills = await alpacaFills({ ...opts, paper: true, fetch: m.fetch, clock: clock() });
    expect(m.calls[0]!.url.startsWith('https://paper-api.alpaca.markets/v2/account/activities/FILL')).toBe(true);
    expect(m.calls[0]!.headers['apca-api-key-id']).toBe('id');
    expect(fills).toHaveLength(102);
    const aapl = fills.find((f) => f.instrument.symbol === 'AAPL')!;
    expect(aapl).toMatchObject({ provider: 'alpaca', side: 'buy', price: 174.78, size: 2, fee: 0, orderId: 'b5abe576-6a8a-49f3-a353-46b72c1ccae9' });
    expect(aapl.instrument.assetClass).toBe('stock');
    const short = fills.find((f) => f.id === 'short')!;
    expect(short.side).toBe('sell');
    expect(short.instrument).toMatchObject({ symbol: 'BTC/USD', assetClass: 'crypto' });
  });
});

describe('importFills', () => {
  it('dispatches and checks instruments', async () => {
    expect(() => importFills('binance', { apiKey: 'k', apiSecret: 's' })).toThrow(/instruments/);
    expect(() => importFills('ftx')).toThrow(InvalidArgumentError);
    const c = mockFetch([{ match: 'convert/tradeFlow', body: fixture('history/binance-convert-tradeflow.json') }]);
    expect(await importFills('binance-convert', { apiKey: 'k', apiSecret: 's', from: Date.UTC(2021, 5, 1), to: Date.UTC(2021, 5, 30), fetch: c.fetch, clock: clock() })).toHaveLength(1);
    const m = mockFetch([{ match: 'TradesHistory', body: fixture('history/kraken-trades-history.json') }]);
    expect(await importFills('kraken', { apiKey: 'k', apiSecret: 'a2V5', fetch: m.fetch, clock: clock() })).toHaveLength(2);
  });
});
