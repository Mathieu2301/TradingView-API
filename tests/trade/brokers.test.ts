import { describe, expect, it } from 'vitest';
import {
  alpacaAccount,
  alpacaOrder,
  alpacaPosition,
  AlpacaPaperBroker,
  AuthenticationError,
  binanceOrder,
  binanceSignature,
  BinanceTestnetBroker,
  createBroker,
  importFills,
  InvalidArgumentError,
  NotSupportedError,
  OrderRefusedError,
  ProviderError,
} from '../../src/index.js';
import { fixture, instantClock, mockFetch } from '../helpers.js';

const NOW = Date.UTC(2026, 11, 4, 12);
const alpacaKeys = { keyId: 'PKTEST', secretKey: 'secret' };
const binanceKeys = { apiKey: 'tk', apiSecret: 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j' };

describe('Alpaca mappings (documentation examples)', () => {
  it('maps an equity order', () => {
    const o = alpacaOrder(fixture('trade/alpaca-order.json'));
    expect(o).toEqual({
      broker: 'alpaca-paper',
      id: '7b08df51-c1ac-453c-99f9-323a5f075f0d',
      clientOrderId: '5680c4bc-9ac1-4a12-a44c-df427ba53032',
      instrument: { symbol: 'AAPL', base: 'AAPL', quote: 'USD', assetClass: 'stock' },
      side: 'buy',
      type: 'limit',
      status: 'pending',
      timeInForce: 'gtc',
      size: 2,
      filledSize: 0,
      limitPrice: 150,
      createdAt: Date.parse('2023-12-12T22:31:24.668Z'),
      updatedAt: Date.parse('2023-12-12T22:31:24.668Z'),
    });
  });

  it('maps a crypto order', () => {
    const o = alpacaOrder(fixture('trade/alpaca-crypto-order.json'));
    expect(o.instrument).toMatchObject({ symbol: 'ETH/USD', assetClass: 'crypto' });
    expect(o).toMatchObject({ size: 0.02, limitPrice: 2100, status: 'pending' });
  });

  it('maps statuses and fills', () => {
    const base = fixture<Record<string, unknown>>('trade/alpaca-order.json');
    expect(alpacaOrder({ ...base, status: 'new' }).status).toBe('open');
    expect(alpacaOrder({ ...base, status: 'partially_filled', filled_qty: '1', filled_avg_price: '149.5' })).toMatchObject({ status: 'partially_filled', filledSize: 1, avgFillPrice: 149.5 });
    expect(alpacaOrder({ ...base, status: 'replaced' }).status).toBe('canceled');
    expect(alpacaOrder({ ...base, status: 'rejected' }).status).toBe('rejected');
    expect(alpacaOrder({ ...base, qty: null, notional: '500', type: 'market', limit_price: null })).toMatchObject({ notional: 500, type: 'market' });
    expect(() => alpacaOrder({ nope: 1 })).toThrow(ProviderError);
  });

  it('maps positions and the account', () => {
    const [p] = fixture<unknown[]>('trade/alpaca-positions.json').map(alpacaPosition);
    expect(p).toEqual({ broker: 'alpaca-paper', instrument: expect.objectContaining({ symbol: 'AAPL' }), size: 5, avgPrice: 100, marketValue: 600, unrealizedPnl: 100 });
    expect(alpacaPosition({ symbol: 'TSLA', qty: '-3', side: 'short', avg_entry_price: '200' }).size).toBe(-3);
    expect(alpacaPosition({ symbol: 'BTCUSD', asset_class: 'crypto', qty: '0.5', side: 'long', avg_entry_price: '60000' }).instrument.symbol).toBe('BTC/USD');
    const a = alpacaAccount(fixture('trade/alpaca-account.json'));
    expect(a).toMatchObject({ paper: true, currency: 'USD', equity: 123346.11, cash: 122086.5, buyingPower: 245432.61, tradingBlocked: false });
    expect(a.dayStartEquity).toBeCloseTo(122011.0975, 3);
  });
});

describe('AlpacaPaperBroker', () => {
  it('refuses any host but the paper API', () => {
    expect(() => new AlpacaPaperBroker({ ...alpacaKeys, baseUrl: 'https://api.alpaca.markets' })).toThrow(OrderRefusedError);
    try {
      new AlpacaPaperBroker({ ...alpacaKeys, baseUrl: 'https://api.alpaca.markets' });
    } catch (e) {
      expect((e as OrderRefusedError).reason).toBe('live');
    }
    expect(new AlpacaPaperBroker(alpacaKeys).host).toBe('paper-api.alpaca.markets');
  });

  it('asks for a paper key', () => {
    const env = { ...process.env };
    delete process.env.APCA_API_KEY_ID;
    delete process.env.APCA_API_SECRET_KEY;
    try {
      expect(() => new AlpacaPaperBroker()).toThrow(/paper account/);
    } finally {
      process.env = env;
    }
  });

  it('places an order with the documented body and headers', async () => {
    const { fetch, calls } = mockFetch([{ match: 'paper-api.alpaca.markets/v2/orders', body: fixture('trade/alpaca-order.json') }]);
    const b = new AlpacaPaperBroker({ ...alpacaKeys, fetch });
    const order = b.normalize({ instrument: 'AAPL', side: 'buy', size: 2, limitPrice: 150, timeInForce: 'gtc', clientOrderId: 'my-id-1' });
    const placed = await b.placeOrder(order);
    expect(placed.id).toBe('7b08df51-c1ac-453c-99f9-323a5f075f0d');
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.headers['apca-api-key-id']).toBe('PKTEST');
    expect(JSON.parse(calls[0]!.body!)).toEqual({ symbol: 'AAPL', side: 'buy', type: 'limit', time_in_force: 'gtc', client_order_id: 'my-id-1', qty: '2', limit_price: '150' });
  });

  it('sends crypto pairs with a slash, defaults to gtc, and checks what Alpaca supports', async () => {
    const b = new AlpacaPaperBroker(alpacaKeys);
    expect(b.normalize({ instrument: 'BTC/USD', side: 'buy', notional: 100 })).toMatchObject({ type: 'market', timeInForce: 'gtc' });
    expect(b.normalize({ instrument: 'AAPL', side: 'buy', size: 1 }).timeInForce).toBe('day');
    expect(() => b.normalize({ instrument: 'BTC/USD', side: 'buy', size: 1, stopPrice: 50000 })).toThrow(NotSupportedError);
    expect(() => b.normalize({ instrument: 'BTC/USD', side: 'buy', size: 1, timeInForce: 'day' })).toThrow(NotSupportedError);
    expect(() => b.normalize({ instrument: 'AAPL', side: 'buy', notional: 100, timeInForce: 'gtc' })).toThrow(NotSupportedError);
    expect(() => b.normalize({ instrument: 'ES@2026-12', side: 'buy', size: 1 })).toThrow(NotSupportedError);
    expect(() => b.normalize({ instrument: 'AAPL', side: 'buy', size: 1, notional: 5 })).toThrow(InvalidArgumentError);
    expect(() => b.normalize({ instrument: 'AAPL', side: 'buy', size: -1 })).toThrow(InvalidArgumentError);
    expect(() => b.normalize({ instrument: 'AAPL', side: 'buy', size: 1, type: 'limit' })).toThrow(/needs limitPrice/);
    expect(() => b.normalize({ instrument: 'AAPL', side: 'buy', size: 1, clientOrderId: 'has space' })).toThrow(InvalidArgumentError);
    expect(b.normalize({ instrument: 'AAPL', side: 'buy', size: 1 }).clientOrderId).toMatch(/^tw-[0-9a-f]{24}$/);
  });

  it('never sends an order twice: after a 5xx it finds the order by its client id', async () => {
    const { fetch, calls } = mockFetch([
      { match: /\/v2\/orders$/, status: 503, body: { message: 'unavailable' } },
      { match: 'orders:by_client_order_id', body: fixture('trade/alpaca-order.json') },
    ]);
    const b = new AlpacaPaperBroker({ ...alpacaKeys, fetch, clock: instantClock(NOW) });
    const placed = await b.placeOrder(b.normalize({ instrument: 'AAPL', side: 'buy', size: 2, limitPrice: 150, clientOrderId: 'x1' }));
    expect(placed.status).toBe('pending');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(calls[1]!.url).toContain('client_order_id=x1');
  });

  it('retries once when the order is not there after a network error', async () => {
    const { fetch, calls } = mockFetch([
      { match: /\/v2\/orders$/, status: 502, body: 'bad gateway' },
      { match: 'orders:by_client_order_id', status: 404, body: { message: 'order not found' } },
      { match: /\/v2\/orders$/, body: fixture('trade/alpaca-order.json') },
    ]);
    const b = new AlpacaPaperBroker({ ...alpacaKeys, fetch, clock: instantClock(NOW) });
    await b.placeOrder(b.normalize({ instrument: 'AAPL', side: 'buy', size: 2, limitPrice: 150, clientOrderId: 'x2' }));
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2);
  });

  it('reports an order Alpaca rejects as a provider error, bad keys as an authentication error', async () => {
    const { fetch } = mockFetch([
      { match: '/v2/orders', status: 403, body: { code: 40310000, message: 'insufficient buying power' } },
      { match: '/v2/account', status: 403, body: { message: 'forbidden.' } },
    ]);
    const b = new AlpacaPaperBroker({ ...alpacaKeys, fetch });
    const err = await b.placeOrder(b.normalize({ instrument: 'AAPL', side: 'buy', size: 1e6 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('40310000');
    await expect(b.getAccount()).rejects.toBeInstanceOf(AuthenticationError);
  });

  it('lists, cancels, reads positions, account and quotes', async () => {
    const { fetch, calls } = mockFetch([
      { match: '/v2/orders?', body: [fixture('trade/alpaca-order.json'), fixture('trade/alpaca-crypto-order.json')] },
      { match: '/v2/orders/7b08df51', body: fixture('trade/alpaca-order.json') },
      { match: '/v2/orders/7b08df51', status: 204, body: '' },
      { match: '/v2/orders/7b08df51', body: { ...fixture<Record<string, unknown>>('trade/alpaca-order.json'), status: 'canceled' } },
      { match: '/v2/positions', body: fixture('trade/alpaca-positions.json') },
      { match: '/v2/account', body: fixture('trade/alpaca-account.json') },
      { match: 'data.alpaca.markets/v1beta3/crypto/us/latest/quotes', body: { quotes: { 'BTC/USD': { ap: 60010, bp: 60000, as: 1, bs: 1 } } } },
      { match: 'data.alpaca.markets/v2/stocks/AAPL/snapshot', body: { latestQuote: { ap: 0, bp: 0 }, latestTrade: { p: 190 } } },
      { match: /\/v2\/orders$/, status: 207, body: [{ id: 'a', status: 200 }, { id: 'b', status: 200 }] },
    ]);
    const b = new AlpacaPaperBroker({ ...alpacaKeys, fetch });
    const list = await b.listOrders({ status: 'all', instruments: ['AAPL', 'ETH/USD'], limit: 10 });
    expect(list).toHaveLength(2);
    expect(calls[0]!.url).toContain('status=all');
    expect(decodeURIComponent(calls[0]!.url)).toContain('symbols=AAPL,ETHUSD');
    expect((await b.cancelOrder({ id: '7b08df51-c1ac-453c-99f9-323a5f075f0d' }))?.status).toBe('canceled');
    expect(calls[2]!.method).toBe('DELETE');
    expect((await b.getPositions())[0]!.size).toBe(5);
    expect((await b.getAccount()).equity).toBe(123346.11);
    expect(await b.quote('BTC/USD')).toEqual({ bid: 60000, ask: 60010 });
    expect(await b.quote('AAPL')).toEqual({ bid: 190, ask: 190 });
    expect(await b.cancelAll()).toBe(2);
  });

  it('reads its fills from the paper account', async () => {
    const { fetch, calls } = mockFetch([{ match: 'paper-api.alpaca.markets/v2/account/activities/FILL', body: fixture('history/alpaca-fills.json') }]);
    const fills = await importFills('alpaca-paper', { ...alpacaKeys, fetch, clock: instantClock(NOW) });
    expect(fills.length).toBeGreaterThan(0);
    expect(fills.every((f) => f.provider === 'alpaca-paper')).toBe(true);
    expect(calls[0]!.url.startsWith('https://paper-api.alpaca.markets/')).toBe(true);
  });
});

describe('Binance mappings (documentation examples)', () => {
  it('maps a FULL order answer with its fills', () => {
    const o = binanceOrder(fixture('trade/binance-order-full.json'));
    expect(o).toMatchObject({
      broker: 'binance-testnet',
      id: '28',
      clientOrderId: '6gCrw2kRUAF9CvJDGP16IP',
      instrument: { symbol: 'BTC/USDT' },
      side: 'sell',
      type: 'market',
      status: 'filled',
      size: 10,
      filledSize: 10,
      createdAt: 1507725176595,
    });
    expect(o.limitPrice).toBeUndefined();
    expect(o.timeInForce).toBeUndefined();
    expect(o.fills).toHaveLength(5);
    expect(o.fills![0]).toEqual({
      provider: 'binance-testnet',
      instrument: expect.objectContaining({ symbol: 'BTC/USDT' }),
      time: 1507725176595,
      side: 'sell',
      price: 4000,
      size: 1,
      fee: 4,
      feeAsset: 'USDT',
      id: '56',
      orderId: '28',
      liquidity: 'taker',
    });
  });

  it('maps query and cancel answers', () => {
    const q = binanceOrder(fixture('trade/binance-order-query.json'));
    expect(q).toMatchObject({ id: '1', clientOrderId: 'myOrder1', instrument: { symbol: 'LTC/BTC' }, type: 'limit', status: 'open', limitPrice: 0.1, size: 1, filledSize: 0, timeInForce: 'gtc', createdAt: 1499827319559 });
    expect(q.stopPrice).toBeUndefined();
    expect(q.avgFillPrice).toBeUndefined();
    const c = binanceOrder(fixture('trade/binance-order-cancel.json'));
    expect(c).toMatchObject({ id: '4', clientOrderId: 'myOrder1', status: 'canceled', limitPrice: 2 });
    const base = fixture<Record<string, unknown>>('trade/binance-order-query.json');
    expect(binanceOrder({ ...base, status: 'PARTIALLY_FILLED', executedQty: '0.5', cummulativeQuoteQty: '0.06' })).toMatchObject({ status: 'partially_filled', avgFillPrice: 0.12 });
    expect(binanceOrder({ ...base, status: 'EXPIRED_IN_MATCH' }).status).toBe('expired');
    expect(binanceOrder({ ...base, type: 'STOP_LOSS_LIMIT', stopPrice: '0.09' })).toMatchObject({ type: 'stop_limit', stopPrice: 0.09, limitPrice: 0.1 });
  });
});

describe('BinanceTestnetBroker', () => {
  it('refuses the live exchange', () => {
    expect(() => new BinanceTestnetBroker({ ...binanceKeys, baseUrl: 'https://api.binance.com' })).toThrow(OrderRefusedError);
    expect(() => createBroker('binance', binanceKeys)).toThrow(/Unknown broker/);
    expect(new BinanceTestnetBroker(binanceKeys).host).toBe('testnet.binance.vision');
  });

  it('never reads the real Binance key', () => {
    const env = { ...process.env };
    process.env.BINANCE_API_KEY = 'real';
    process.env.BINANCE_API_SECRET = 'real';
    delete process.env.BINANCE_TESTNET_API_KEY;
    try {
      expect(() => new BinanceTestnetBroker()).toThrow(/BINANCE_TESTNET_API_KEY/);
    } finally {
      process.env = env;
    }
  });

  it('signs a FULL order on the testnet with the documented parameters', async () => {
    const { fetch, calls } = mockFetch([{ match: 'testnet.binance.vision/api/v3/order?', body: fixture('trade/binance-order-full.json') }]);
    const b = new BinanceTestnetBroker({ ...binanceKeys, fetch, clock: instantClock(NOW) });
    const order = b.normalize({ instrument: 'BTC/USDT', side: 'sell', size: 10, clientOrderId: 'abc' });
    expect(order.timeInForce).toBe('ioc');
    const placed = await b.placeOrder(order);
    expect(placed.fills).toHaveLength(5);
    const url = new URL(calls[0]!.url);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.headers['x-mbx-apikey']).toBe('tk');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', quantity: '10', newClientOrderId: 'abc', newOrderRespType: 'FULL', timestamp: String(NOW) });
    expect(url.searchParams.has('timeInForce')).toBe(false);
    const query = url.search.slice(1).replace(/&signature=.*$/, '');
    expect(url.searchParams.get('signature')).toBe(await binanceSignature(binanceKeys.apiSecret, query));
  });

  it('maps limit, stop and notional orders', async () => {
    const { fetch, calls } = mockFetch([{ match: '/api/v3/order', body: fixture('trade/binance-order-query.json'), repeat: true }]);
    const b = new BinanceTestnetBroker({ ...binanceKeys, fetch, clock: instantClock(NOW) });
    await b.placeOrder(b.normalize({ instrument: 'BTC/USDT', side: 'buy', size: 0.001, limitPrice: 50000.5 }));
    await b.placeOrder(b.normalize({ instrument: 'BTC/USDT', side: 'buy', notional: 25 }));
    await b.placeOrder(b.normalize({ instrument: 'BTC/USDT', side: 'sell', size: 0.001, stopPrice: 40000, limitPrice: 39900 }));
    const p = calls.map((c) => Object.fromEntries(new URL(c.url).searchParams));
    expect(p[0]).toMatchObject({ type: 'LIMIT', timeInForce: 'GTC', quantity: '0.001', price: '50000.5' });
    expect(p[1]).toMatchObject({ type: 'MARKET', quoteOrderQty: '25' });
    expect(p[1]!.quantity).toBeUndefined();
    expect(p[2]).toMatchObject({ type: 'STOP_LOSS_LIMIT', stopPrice: '40000', price: '39900', timeInForce: 'GTC' });
    expect(() => b.normalize({ instrument: 'AAPL', side: 'buy', size: 1 })).toThrow(NotSupportedError);
    expect(() => b.normalize({ instrument: 'BTC/USDT', side: 'buy', size: 1, limitPrice: 1, timeInForce: 'day' })).toThrow(NotSupportedError);
  });

  it('returns the first order when Binance says the client id was already sent', async () => {
    const { fetch, calls } = mockFetch([
      { match: '/api/v3/order?', status: 400, body: { code: -2010, msg: 'Duplicate order sent.' } },
      { match: '/api/v3/order?', body: fixture('trade/binance-order-query.json') },
    ]);
    const b = new BinanceTestnetBroker({ ...binanceKeys, fetch, clock: instantClock(NOW) });
    const o = await b.placeOrder(b.normalize({ instrument: 'LTC/BTC', side: 'buy', size: 1, limitPrice: 0.1, clientOrderId: 'myOrder1' }));
    expect(o.clientOrderId).toBe('myOrder1');
    expect(calls[1]!.method).toBe('GET');
    expect(calls[1]!.url).toContain('origClientOrderId=myOrder1');
  });

  it('passes other rejections through with their code', async () => {
    const { fetch } = mockFetch([{ match: '/api/v3/order?', status: 400, body: { code: -2010, msg: 'Account has insufficient balance for requested action.' } }]);
    const b = new BinanceTestnetBroker({ ...binanceKeys, fetch, clock: instantClock(NOW) });
    const err = await b.placeOrder(b.normalize({ instrument: 'BTC/USDT', side: 'buy', size: 100 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('-2010');
  });

  it('queries, cancels and reads open orders', async () => {
    const { fetch, calls } = mockFetch([
      { match: '/api/v3/order?', status: 400, body: { code: -2013, msg: 'Order does not exist.' } },
      { match: '/api/v3/order?', body: fixture('trade/binance-order-cancel.json') },
      { match: '/api/v3/openOrders?', body: [fixture('trade/binance-order-query.json')] },
      { match: '/api/v3/openOrders?', body: [fixture('trade/binance-order-query.json')] },
      { match: '/api/v3/openOrders?', body: [fixture('trade/binance-order-cancel.json')] },
    ]);
    const b = new BinanceTestnetBroker({ ...binanceKeys, fetch, clock: instantClock(NOW) });
    expect(await b.getOrder({ id: '9', instrument: 'LTC/BTC' })).toBeUndefined();
    expect((await b.cancelOrder({ id: '4', instrument: 'LTC/BTC' }))?.status).toBe('canceled');
    expect(calls[1]!.method).toBe('DELETE');
    const open = await b.listOrders();
    expect(open).toHaveLength(1);
    expect(new URL(calls[2]!.url).searchParams.has('symbol')).toBe(false);
    expect(await b.cancelAll()).toBe(1);
    expect(calls.at(-1)!.method).toBe('DELETE');
    expect(calls.at(-1)!.url).toContain('symbol=LTCBTC');
    await expect(b.getOrder({ id: '1' })).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(b.listOrders({ status: 'closed' })).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('values the account and reports balances as positions', async () => {
    const { fetch } = mockFetch([
      { match: '/api/v3/account', body: fixture('trade/binance-account.json'), repeat: true },
      { match: '/api/v3/ticker/bookTicker', body: fixture('trade/binance-book-tickers.json') },
    ]);
    const b = new BinanceTestnetBroker({ ...binanceKeys, fetch, clock: instantClock(NOW), valuationAsset: 'BTC' });
    const a = await b.getAccount();
    expect(a).toMatchObject({ paper: true, currency: 'BTC', cash: 4723846.89208129, tradingBlocked: false });
    expect(a.equity).toBeCloseTo(4723846.89208129 + 4763368.68006011 * 4, 2);
    const positions = await b.getPositions();
    expect(positions).toEqual([{ broker: 'binance-testnet', instrument: expect.objectContaining({ symbol: 'LTC/BTC' }), size: 4763368.68006011 }]);
  });

  it('reads its fills from the testnet', async () => {
    const { fetch, calls } = mockFetch([{ match: 'testnet.binance.vision/api/v3/myTrades', body: fixture('history/binance-mytrades.json') }]);
    const fills = await importFills('binance-testnet', { ...binanceKeys, instruments: ['BNB/BTC'], fetch, clock: instantClock(NOW) });
    expect(fills.every((f) => f.provider === 'binance-testnet')).toBe(true);
    expect(calls[0]!.url.startsWith('https://testnet.binance.vision/')).toBe(true);
  });
});
