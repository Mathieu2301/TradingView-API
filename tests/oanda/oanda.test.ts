import { describe, expect, it } from 'vitest';
import {
  AuthenticationError,
  createBroker,
  createProvider,
  guard,
  importFills,
  instrument,
  InvalidArgumentError,
  LIVE_BROKER_IDS,
  NotSupportedError,
  OandaClient,
  OandaLiveBroker,
  OandaPracticeBroker,
  OandaProvider,
  oandaCandle,
  oandaFill,
  oandaGranularity,
  oandaOrderBody,
  OrderRefusedError,
  SANDBOX_BROKER_IDS,
  type GuardOptions,
} from '../../src/index.js';
import { fixture, instantClock, mockFetch, type Route } from '../helpers.js';

const NOW = Date.UTC(2026, 11, 4, 11, 30);
const ACC = '101-004-1234567-001';
const ACCOUNTS = /\/v3\/accounts(\?|$)/;

const accounts = (body = fixture('oanda/accounts.json')): Route => ({ match: ACCOUNTS, body, repeat: true });
const route = (match: string | RegExp, file: string, extra: Partial<Route> = {}): Route => ({ match, body: fixture(`oanda/${file}`), ...extra });

function practice(routes: Route[], options: Record<string, unknown> = {}) {
  const m = mockFetch([accounts(), ...routes]);
  return { ...m, broker: new OandaPracticeBroker({ token: 'practice-token', fetch: m.fetch, clock: instantClock(NOW), ...options }) };
}

describe('oanda client', () => {
  it('tells practice from live by host only, and refuses practice use of a live client without a request', async () => {
    const m = mockFetch([]);
    await expect(new OandaClient('oanda', { environment: 'live', token: 't', fetch: m.fetch }).practiceAccount()).rejects.toThrow(OrderRefusedError);
    await expect(new OandaClient('oanda', { environment: 'practice', baseUrl: 'https://api-fxtrade.oanda.com', token: 't', fetch: m.fetch }).practiceAccount()).rejects.toThrow(/not the fxTrade Practice host/);
    expect(m.calls).toHaveLength(0);
  });

  it('sends the token as a bearer and asks for RFC 3339 times', async () => {
    const { fetch, calls } = mockFetch([accounts()]);
    const client = new OandaClient('oanda', { token: 'tok', fetch });
    expect(client.environment).toBe('practice');
    expect(client.host).toBe('api-fxpractice.oanda.com');
    expect(await client.accountId()).toBe(ACC);
    expect(calls[0]!.url).toBe('https://api-fxpractice.oanda.com/v3/accounts');
    expect(calls[0]!.headers.authorization).toBe('Bearer tok');
    expect(calls[0]!.headers['accept-datetime-format']).toBe('RFC3339');
  });

  it('names the variable to set when the token is missing', async () => {
    const saved = { ...process.env };
    try {
      delete process.env.OANDA_PRACTICE_TOKEN;
      delete process.env.OANDA_LIVE_TOKEN;
      await expect(new OandaClient('oanda', { fetch: mockFetch([]).fetch }).accounts()).rejects.toThrow(/OANDA_PRACTICE_TOKEN/);
      await expect(new OandaClient('oanda', { environment: 'live', fetch: mockFetch([]).fetch }).accounts()).rejects.toThrow(AuthenticationError);
      process.env.OANDA_ENVIRONMENT = 'live';
      expect(new OandaClient('oanda', { fetch: mockFetch([]).fetch }).host).toBe('api-fxtrade.oanda.com');
      process.env.OANDA_ENVIRONMENT = 'demo';
      expect(() => new OandaClient('oanda', { fetch: mockFetch([]).fetch })).toThrow(InvalidArgumentError);
    } finally {
      process.env = saved;
    }
  });

  it('needs an account id when the token has several, and checks the one given', async () => {
    const two = fixture('oanda/accounts-two.json');
    await expect(new OandaClient('oanda', { token: 't', fetch: mockFetch([accounts(two)]).fetch }).accountId()).rejects.toThrow(/OANDA_PRACTICE_ACCOUNT_ID/);
    expect(await new OandaClient('oanda', { token: 't', accountId: '101-004-1234567-002', fetch: mockFetch([accounts(two)]).fetch }).accountId()).toBe('101-004-1234567-002');
    await expect(new OandaClient('oanda', { token: 't', accountId: '101-004-9999999-001', fetch: mockFetch([accounts(two)]).fetch }).accountId()).rejects.toThrow(/not one of this token's accounts/);
    await expect(new OandaClient('oanda', { token: 't', accountId: 'nope', fetch: mockFetch([]).fetch }).accountId()).rejects.toThrow(/invalid account id/);
  });

  it('follows transaction pages on the API host only', async () => {
    const client = new OandaClient('oanda', { token: 't', fetch: mockFetch([]).fetch });
    await expect(client.page('https://evil.example.com/v3/accounts/x/transactions/idrange?from=1&to=2')).rejects.toThrow(/unexpected host/);
  });
});

describe('oanda provider', () => {
  it('maps timeframes to granularities', () => {
    expect(oandaGranularity('1h')).toBe('H1');
    expect(oandaGranularity('5s')).toBe('S5');
    expect(oandaGranularity('1M')).toBe('M');
    expect(oandaGranularity('1w')).toBe('W');
    expect(oandaGranularity('7m')).toBeUndefined();
    expect(createProvider('oanda')).toBeInstanceOf(OandaProvider);
    expect(new OandaProvider({ token: 't' }).nativeSymbol('XAU/USD')).toBe('XAU_USD');
    expect(new OandaProvider({ token: 't' }).nativeSymbol(instrument('DE30/EUR', { native: 'DE30_EUR' }))).toBe('DE30_EUR');
    expect(() => new OandaProvider({ token: 't' }).nativeSymbol('ES@2026-12')).toThrow(/futures/);
  });

  it('parses candles, complete flag included', () => {
    expect(oandaCandle({ time: '2026-12-04T09:00:00.000000000Z', volume: 5, complete: true, mid: { o: '1', h: '2', l: '0.5', c: '1.5' } })).toEqual({
      time: Date.UTC(2026, 11, 4, 9),
      open: 1,
      high: 2,
      low: 0.5,
      close: 1.5,
      volume: 5,
      closed: true,
    });
    expect(oandaCandle({ time: 'x', mid: {} })).toBeUndefined();
    expect(oandaCandle({ time: '2026-12-04T09:00:00Z', bid: { o: 1, h: 1, l: 1, c: 1 } }, 'bid')?.open).toBe(1);
  });

  it('reads the latest candles aligned on UTC, without a future `to`', async () => {
    const { fetch, calls } = mockFetch([accounts(), route('/candles', 'candles-eurusd-h1.json')]);
    const p = new OandaProvider({ token: 't', fetch, clock: instantClock(NOW) });
    const candles = await p.getCandles('EUR/USD', '1h', { limit: 3 });
    expect(candles.map((c) => c.close)).toEqual([1.08501, 1.08466, 1.08481]);
    expect(candles.map((c) => c.closed)).toEqual([true, true, false]);
    const url = new URL(calls[1]!.url);
    expect(url.pathname).toBe(`/v3/accounts/${ACC}/instruments/EUR_USD/candles`);
    expect(Object.fromEntries(url.searchParams)).toEqual({ granularity: 'H1', price: 'M', alignmentTimezone: 'UTC', dailyAlignment: '0', weeklyAlignment: 'Monday', count: '3' });
  });

  it('pages forward from `from` with count, 5 000 at a time', async () => {
    const page = (start: number, n: number) => ({
      candles: Array.from({ length: n }, (_, i) => ({ time: new Date(start + i * 60_000).toISOString(), volume: 1, complete: true, mid: { o: '1', h: '1', l: '1', c: '1' } })),
    });
    const from = Date.UTC(2026, 10, 1);
    const { fetch, calls: all } = mockFetch([
      accounts(),
      { match: '/candles', body: page(from, 5000) },
      { match: '/candles', body: page(from + 5000 * 60_000, 1200) },
    ]);
    const p = new OandaProvider({ token: 't', fetch, clock: instantClock(NOW) });
    const candles = await p.getCandles('EUR/USD', '1m', { from, to: from + 10_000 * 60_000 });
    expect(candles).toHaveLength(6200);
    const calls = all.filter((c) => c.url.includes('/candles'));
    expect(new URL(calls[0]!.url).searchParams.get('from')).toBe(new Date(from).toISOString());
    expect(new URL(calls[0]!.url).searchParams.get('count')).toBe('5000');
    expect(new URL(calls[1]!.url).searchParams.get('from')).toBe(new Date(from + 4999 * 60_000 + 1).toISOString());
  });

  it('pages backward with `to` when the range ends in the past', async () => {
    const { fetch, calls } = mockFetch([accounts(), route('/candles', 'candles-eurusd-h1.json')]);
    const p = new OandaProvider({ token: 't', fetch, clock: instantClock(NOW) });
    const to = Date.UTC(2026, 11, 4, 10);
    const candles = await p.getCandles('EUR/USD', '1h', { to, limit: 2 });
    expect(candles.map((c) => c.time)).toEqual([Date.UTC(2026, 11, 4, 9), to]);
    expect(new URL(calls[1]!.url).searchParams.get('to')).toBe(new Date(to + 1).toISOString());
  });

  it('quotes from the pricing endpoint of the account', async () => {
    const { fetch, calls } = mockFetch([accounts(), route('/pricing', 'pricing-xauusd.json')]);
    const q = await new OandaProvider({ token: 't', fetch }).getQuote('XAU/USD');
    expect(q).toMatchObject({ bid: 2651.215, ask: 2651.565, bidSize: 250, askSize: 250, tradeable: true, time: Date.parse('2026-12-04T11:20:00.987Z') });
    expect(calls[1]!.url).toBe(`https://api-fxpractice.oanda.com/v3/accounts/${ACC}/pricing?instruments=XAU_USD`);
  });

  it('lists instruments by type and gives one instrument', async () => {
    const { fetch, calls } = mockFetch([accounts(), route('/instruments', 'instruments.json')]);
    const p = new OandaProvider({ token: 't', fetch });
    const metals = await p.instruments('metal');
    expect(metals.map((i) => i.name)).toEqual(['XAU_USD']);
    expect(metals[0]!.instrument).toMatchObject({ symbol: 'XAU/USD', assetClass: 'forex', native: 'XAU_USD' });
    const eur = await p.instrumentInfo('EUR/USD');
    expect(eur).toMatchObject({ pip: 0.0001, tradeUnitsPrecision: 0, maximumOrderUnits: 1e8 });
    expect((await p.instrumentInfo('SPX500_USD')).minimumTradeSize).toBe(0.1);
    await expect(p.instrumentInfo('BTC/USD')).rejects.toThrow(/not tradeable/);
    expect(calls.filter((c) => c.url.includes('/instruments'))).toHaveLength(1);
  });

  it('has no trade feed', () => {
    expect(() => new OandaProvider({ token: 't' }).streamTrades('EUR/USD')).toThrow(NotSupportedError);
    expect(new OandaProvider({ token: 't' }).capabilities.trades).toBe(false);
  });
});

describe('oanda brokers', () => {
  it('are registered, practice on the practice host and live on the live host', () => {
    expect(SANDBOX_BROKER_IDS).toContain('oanda-practice');
    expect(LIVE_BROKER_IDS).toContain('oanda-live');
    expect(createBroker('oanda-practice', { token: 't' })).toMatchObject({ id: 'oanda-practice', environment: 'paper', host: 'api-fxpractice.oanda.com' });
    expect(createBroker('oanda-live', { token: 't' })).toMatchObject({ id: 'oanda-live', environment: 'live', host: 'api-fxtrade.oanda.com' });
    expect(new OandaLiveBroker({ token: 't' })).toBeInstanceOf(OandaLiveBroker);
  });

  it('refuse a host that is not theirs', () => {
    expect(() => new OandaPracticeBroker({ token: 't', baseUrl: 'https://api-fxtrade.oanda.com' })).toThrow(OrderRefusedError);
    expect(() => new OandaLiveBroker({ token: 't', baseUrl: 'https://api-fxpractice.oanda.com' })).toThrow(InvalidArgumentError);
  });

  it('read the practice and live tokens from their own variables', async () => {
    const saved = { ...process.env };
    try {
      process.env.OANDA_PRACTICE_TOKEN = 'p';
      delete process.env.OANDA_LIVE_TOKEN;
      const live = new OandaLiveBroker({ fetch: mockFetch([]).fetch });
      await expect(live.getAccount()).rejects.toThrow(/OANDA_LIVE_TOKEN/);
    } finally {
      process.env = saved;
    }
  });

  it('practice checks the host before every account call', async () => {
    const m = mockFetch([]);
    const b = new OandaPracticeBroker({ token: 't', fetch: m.fetch });
    // Even if the client were switched to live behind its back, nothing goes out.
    (b.client as unknown as { environment: string }).environment = 'live';
    await expect(b.getAccount()).rejects.toThrow(OrderRefusedError);
    await expect(b.placeOrder(b.normalize({ instrument: 'EUR/USD', side: 'buy', size: 1000 }))).rejects.toThrow(/not the fxTrade Practice host/);
    expect(m.calls).toHaveLength(0);
  });

  it('normalize: units, forex class, OANDA order types and times in force', () => {
    const b = new OandaPracticeBroker({ token: 't' });
    const o = b.normalize({ instrument: 'EUR/USD', side: 'sell', size: 1000, clientOrderId: 'tw-1' });
    expect(o).toMatchObject({ type: 'market', timeInForce: 'fok', instrument: { symbol: 'EUR/USD', assetClass: 'forex' } });
    expect(b.normalize({ instrument: 'XAU/USD', side: 'buy', size: 1, limitPrice: 2600 }).timeInForce).toBe('gtc');
    expect(() => b.normalize({ instrument: 'EUR/USD', side: 'buy', notional: 100 })).toThrow(/not a notional/);
    expect(() => b.normalize({ instrument: 'EUR/USD', side: 'buy', size: 1, limitPrice: 1, stopPrice: 1 })).toThrow(/stop-limit/);
    expect(() => b.normalize({ instrument: 'EUR/USD', side: 'buy', size: 1, timeInForce: 'gtc' })).toThrow(/fok or ioc/);
    expect(() => b.normalize({ instrument: 'ES@2026-12', side: 'buy', size: 1 })).toThrow(/futures/);
    expect(oandaOrderBody(o)).toEqual({
      order: { type: 'MARKET', instrument: 'EUR_USD', units: '-1000', timeInForce: 'FOK', positionFill: 'DEFAULT', clientExtensions: { id: 'tw-1', tag: 'tickwire' } },
    });
    expect(oandaOrderBody(b.normalize({ instrument: 'XAU/USD', side: 'buy', size: 2, stopPrice: 2700.5, timeInForce: 'day', clientOrderId: 'x' })).order).toMatchObject({
      type: 'STOP',
      units: '2',
      price: '2700.5',
      timeInForce: 'GFD',
    });
  });

  it('places a market order once and reads the fill from the answer', async () => {
    const { broker, calls } = practice([route('/instruments', 'instruments.json'), { match: `/accounts/${ACC}/orders`, status: 201, body: fixture('oanda/order-market-filled.json') }]);
    const order = await broker.placeOrder(broker.normalize({ instrument: 'EUR/USD', side: 'buy', size: 1000, clientOrderId: 'tw-abc' }));
    expect(order).toMatchObject({ broker: 'oanda-practice', id: '13', clientOrderId: 'tw-abc', status: 'filled', filledSize: 1000, avgFillPrice: 1.0849, size: 1000 });
    const post = calls.find((c) => c.method === 'POST')!;
    expect(JSON.parse(post.body!).order).toMatchObject({ instrument: 'EUR_USD', units: '1000', clientExtensions: { id: 'tw-abc' } });
  });

  it('reports a FOK order OANDA cancelled (market closed) as canceled', async () => {
    const { broker } = practice([route('/instruments', 'instruments.json'), { match: '/orders', status: 201, body: fixture('oanda/order-market-cancelled.json') }]);
    const order = await broker.placeOrder(broker.normalize({ instrument: 'EUR/USD', side: 'sell', size: 1000, clientOrderId: 'tw-closed' }));
    expect(order).toMatchObject({ status: 'canceled', filledSize: 0, side: 'sell' });
  });

  it('keeps a limit order open', async () => {
    const { broker } = practice([route('/instruments', 'instruments.json'), { match: '/orders', status: 201, body: fixture('oanda/order-limit-created.json') }]);
    const order = await broker.placeOrder(broker.normalize({ instrument: 'XAU/USD', side: 'buy', size: 2, limitPrice: 2600, clientOrderId: 'tw-limit' }));
    expect(order).toMatchObject({ status: 'open', type: 'limit', limitPrice: 2600, id: '17' });
  });

  it('on a duplicate client id, returns the existing order instead of placing another', async () => {
    const { broker, calls } = practice([
      route('/instruments', 'instruments.json'),
      { match: /\/orders$/, status: 400, body: fixture('oanda/order-reject-duplicate.json') },
      route('/orders/%40tw-abc', 'order-filled.json'),
      route('/transactions/14', 'transaction-14.json'),
    ]);
    const order = await broker.placeOrder(broker.normalize({ instrument: 'EUR/USD', side: 'buy', size: 1000, clientOrderId: 'tw-abc' }));
    expect(order).toMatchObject({ id: '13', status: 'filled', avgFillPrice: 1.0849 });
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('refuses fractional units where OANDA wants whole ones, before sending', async () => {
    const { broker, calls } = practice([route('/instruments', 'instruments.json')]);
    await expect(broker.placeOrder(broker.normalize({ instrument: 'EUR/USD', side: 'buy', size: 10.5 }))).rejects.toThrow(/steps of 1 units/);
    await expect(broker.placeOrder(broker.normalize({ instrument: 'XAU/USD', side: 'buy', size: 6000 }))).rejects.toThrow(/maximum of 5000/);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('gets an order by client id, with its fill price', async () => {
    const { broker, calls } = practice([route('/orders/%40tw-abc', 'order-filled.json'), route('/transactions/14', 'transaction-14.json')]);
    expect(await broker.getOrder({ clientOrderId: 'tw-abc' })).toMatchObject({ id: '13', status: 'filled', filledSize: 1000, avgFillPrice: 1.0849, createdAt: Date.parse('2026-12-04T11:21:00.100Z') });
    expect(calls[1]!.url).toBe(`https://api-fxpractice.oanda.com/v3/accounts/${ACC}/orders/%40tw-abc`);
    const missing = practice([{ match: '/orders/', status: 404, body: { errorMessage: 'The Order specified does not exist' } }]);
    expect(await missing.broker.getOrder({ id: '999' })).toBeUndefined();
  });

  it('lists pending entry orders and leaves stop-losses out', async () => {
    const { broker } = practice([route('/pendingOrders', 'pending-orders.json', { repeat: true })]);
    const open = await broker.listOrders();
    expect(open.map((o) => [o.id, o.type, o.side, o.timeInForce])).toEqual([
      ['17', 'limit', 'buy', 'gtc'],
      ['20', 'stop', 'sell', 'day'],
    ]);
    expect((await broker.listOrders({ instruments: ['XAU/USD'] })).map((o) => o.id)).toEqual(['17']);
  });

  it('cancels by id; cancelAll keeps protective orders', async () => {
    const { broker, calls } = practice([
      route('/pendingOrders', 'pending-orders.json'),
      { match: '/orders/17/cancel', body: { orderCancelTransaction: { id: '21', orderID: '17' } } },
      { match: /\/orders\/17$/, body: { order: { ...fixture<{ orders: object[] }>('oanda/pending-orders.json').orders[0], state: 'CANCELLED' } } },
      { match: '/orders/20/cancel', body: { orderCancelTransaction: { id: '22', orderID: '20' } } },
      { match: /\/orders\/20$/, body: { order: { ...fixture<{ orders: object[] }>('oanda/pending-orders.json').orders[2], state: 'CANCELLED' } } },
    ]);
    expect(await broker.cancelAll()).toBe(2);
    expect(calls.filter((c) => c.method === 'PUT').map((c) => new URL(c.url).pathname)).toEqual([`/v3/accounts/${ACC}/orders/17/cancel`, `/v3/accounts/${ACC}/orders/20/cancel`]);
  });

  it('reads positions (signed, per side) and the account', async () => {
    const { broker } = practice([route('/openPositions', 'open-positions.json'), route('/summary', 'summary.json')]);
    expect(await broker.getPositions()).toEqual([
      { broker: 'oanda-practice', instrument: expect.objectContaining({ symbol: 'EUR/USD' }), size: 1000, avgPrice: 1.0849, unrealizedPnl: -0.11 },
      { broker: 'oanda-practice', instrument: expect.objectContaining({ symbol: 'USD/JPY' }), size: -2000, avgPrice: 150.12, unrealizedPnl: 3.2 },
    ]);
    expect(await broker.getAccount()).toEqual({ broker: 'oanda-practice', paper: true, currency: 'USD', equity: 99987.421, cash: 100000, buyingPower: 99555.321 });
  });

  it('live broker is tagged live and reports a real-money account', async () => {
    const m = mockFetch([accounts(fixture('oanda/accounts-live.json')), route('/summary', 'summary.json')]);
    const live = new OandaLiveBroker({ token: 'live', fetch: m.fetch });
    expect(await live.getAccount()).toMatchObject({ broker: 'oanda-live', paper: false });
    expect(m.calls[0]!.url.startsWith('https://api-fxtrade.oanda.com/')).toBe(true);
  });
});

describe('oanda behind the guard', () => {
  const limits = (extra: Partial<GuardOptions> = {}): GuardOptions => ({ instruments: ['EUR/USD', 'XAU/USD'], maxOrderNotional: 5000, stateDir: false, clock: instantClock(NOW), ...extra });
  const quoteRoutes = (): Route[] => [
    { match: '/pricing', body: { prices: [{ instrument: 'EUR_USD', time: '2026-12-04T11:20:00Z', bids: [{ price: '1.08480', liquidity: 1e6 }], asks: [{ price: '1.08490', liquidity: 1e6 }] }] }, repeat: true },
    route('/openPositions', 'open-positions.json', { repeat: true }),
    { match: '/pendingOrders', body: { orders: [] }, repeat: true },
    route('/summary', 'summary.json', { repeat: true }),
  ];

  it('values a forex order in the quote currency and allows a short with allowShort', async () => {
    const { broker } = practice(quoteRoutes());
    const g = guard(broker, limits({ allowShort: true, dryRun: true }));
    const r = await g.placeOrder({ instrument: 'EUR/USD', side: 'sell', size: 3000 });
    expect(r.status).toBe('dry_run');
    if (r.status !== 'dry_run') return;
    expect(r.proposal.notional).toBeCloseTo(3254.4, 6);
    expect(r.proposal.position).toEqual({ before: 1000, after: -2000 });
  });

  it('refuses a short without allowShort and an order over the value limit', async () => {
    const { broker } = practice(quoteRoutes());
    const g = guard(broker, limits({ dryRun: true }));
    await expect(g.placeOrder({ instrument: 'EUR/USD', side: 'sell', size: 3000 })).rejects.toThrow(/shorting is off/);
    await expect(g.placeOrder({ instrument: 'EUR/USD', side: 'buy', size: 10_000 })).rejects.toThrow(/over the limit of 5000/);
  });

  it('refuses oanda-live without live: true and its limits', () => {
    const live = new OandaLiveBroker({ token: 'x' });
    expect(() => guard(live, limits())).toThrow(OrderRefusedError);
    expect(() => guard(live, limits({ live: true }))).toThrow(/dailyLossLimit and maxOrderSize/);
    expect(() => guard(live, limits({ live: true, dailyLossLimit: 100, maxOrderSize: 10_000 }))).not.toThrow();
  });
});

describe('oanda trade history', () => {
  it('parses ORDER_FILL transactions', () => {
    expect(oandaFill({ type: 'ORDER_FILL', id: '22', time: '2026-12-04T15:00:00Z', instrument: 'XAU_USD', units: '-1', price: '2655.1', commission: '0.35', orderID: '21' }, 'USD')).toEqual({
      provider: 'oanda',
      instrument: expect.objectContaining({ symbol: 'XAU/USD', assetClass: 'forex' }),
      time: Date.UTC(2026, 11, 4, 15),
      side: 'sell',
      price: 2655.1,
      size: 1,
      fee: 0.35,
      feeAsset: 'USD',
      id: '22',
      orderId: '21',
    });
    expect(oandaFill({ type: 'ORDER_CANCEL' }, 'USD')).toBeUndefined();
  });

  it('imports fills page by page, oldest first, within the range', async () => {
    const { fetch, calls } = mockFetch([
      accounts(),
      route('/summary', 'summary.json'),
      route(/\/transactions\?/, 'transactions-index.json'),
      route('idrange?from=1&', 'transactions-page1.json'),
      route('idrange?from=15&', 'transactions-page2.json'),
    ]);
    const pages: number[] = [];
    const fills = await importFills('oanda-practice', { token: 't', fetch, from: '2026-12-01', to: '2026-12-05', clock: instantClock(NOW), onPage: (p) => pages.push(p.fills) });
    expect(fills.map((f) => [f.id, f.instrument.symbol, f.side, f.size, f.price, f.fee])).toEqual([
      ['6', 'USD/JPY', 'sell', 2000, 150.12, 0],
      ['14', 'EUR/USD', 'buy', 1000, 1.0849, 0],
      ['22', 'XAU/USD', 'sell', 1, 2655.1, 0.35],
    ]);
    expect(fills.every((f) => f.provider === 'oanda-practice' && f.feeAsset === 'USD')).toBe(true);
    expect(pages).toEqual([2, 1]);
    const index = new URL(calls[2]!.url);
    expect(Object.fromEntries(index.searchParams)).toEqual({ type: 'ORDER_FILL', pageSize: '1000', from: '2026-12-01T00:00:00.000Z', to: '2026-12-05T00:00:00.000Z' });
  });

  it('splits a long history into windows of a year, from the account creation', async () => {
    const summary = fixture<{ account: Record<string, unknown> }>('oanda/summary.json');
    summary.account.createdTime = '2024-06-01T00:00:00.000000000Z';
    const { fetch, calls } = mockFetch([accounts(), { match: '/summary', body: summary }, { match: /\/transactions\?/, body: { pages: [] }, repeat: true }]);
    expect(await importFills('oanda-practice', { token: 't', fetch, clock: instantClock(NOW) })).toEqual([]);
    const windows = calls.filter((c) => /\/transactions\?/.test(c.url)).map((c) => new URL(c.url).searchParams);
    expect(windows.map((w) => w.get('from'))).toEqual(['2024-06-01T00:00:00.000Z', '2025-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z']);
    expect(windows.at(-1)!.get('to')).toBe(new Date(NOW).toISOString());
  });

  it('the live venue uses the live host and token variable', async () => {
    const saved = { ...process.env };
    try {
      delete process.env.OANDA_LIVE_TOKEN;
      await expect(importFills('oanda', { fetch: mockFetch([]).fetch })).rejects.toThrow(/OANDA_LIVE_TOKEN/);
    } finally {
      process.env = saved;
    }
  });
});
