import { describe, expect, it } from 'vitest';
import {
  AuthenticationError,
  createBroker,
  createProvider,
  guard,
  ibkrAccount,
  ibkrAvailability,
  ibkrBar,
  ibkrCandle,
  ibkrFill,
  IbkrGateway,
  ibkrOrder,
  ibkrOrderBody,
  ibkrOrderType,
  IbkrPaperBroker,
  ibkrPosition,
  IbkrProvider,
  ibkrTime,
  instrument,
  InvalidArgumentError,
  isLoopback,
  loopbackFetch,
  NotSupportedError,
  OrderRefusedError,
  parseInfo,
  parseSnapshot,
  pickFuture,
  ProviderError,
  snapshotNumber,
  type FetchLike,
} from '../../src/index.js';
import { normalizeRequest } from '../../src/trade/common.js';
import { fixture, instantClock, mockFetch, type Route } from '../helpers.js';

const NOW = Date.UTC(2026, 11, 4, 12);
const f = (name: string) => fixture(`ibkr/${name}`);
const session = (paper = true): Route[] => [
  { match: '/iserver/auth/status', body: f('auth-status.json') },
  { match: '/iserver/accounts', body: paper ? f('accounts-paper.json') : { accounts: ['U7654321'], selectedAccount: 'U7654321', isPaper: false } },
];
const ES = [
  { match: '/iserver/secdef/search', body: f('secdef-search-es.json') },
  { match: '/trsrv/futures', body: f('futures-es.json') },
  { match: '/iserver/contract/495512563/info', body: f('contract-info-es.json') },
];

function gw(routes: Route[]) {
  const m = mockFetch(routes);
  const gateway = new IbkrGateway({ fetch: m.fetch, clock: instantClock(NOW) });
  return { gateway, calls: m.calls };
}

describe('ibkr: helpers', () => {
  it('recognises loopback hosts only', () => {
    for (const h of ['localhost', '127.0.0.1', '127.8.0.1', '[::1]']) expect(isLoopback(h)).toBe(true);
    for (const h of ['example.com', '10.0.0.1', 'localhost.evil.com', '192.168.1.2']) expect(isLoopback(h)).toBe(false);
  });

  it('never skips certificate checks off this machine', async () => {
    await expect(loopbackFetch()('https://example.com/v1/api/tickle')).rejects.toThrow(InvalidArgumentError);
  });

  it('formats history times and bar sizes', () => {
    expect(ibkrTime(Date.UTC(2026, 11, 3, 23, 45, 7))).toBe('20261203-23:45:07');
    expect(ibkrBar('5m')).toBe('5min');
    expect(ibkrBar('1M')).toBe('1m');
    expect(ibkrBar('1h')).toBe('1h');
    expect(ibkrBar('7m')).toBeUndefined();
  });

  it('reads snapshot values', () => {
    expect(snapshotNumber('168.42')).toBe(168.42);
    expect(snapshotNumber('C168.42')).toBe(168.42);
    expect(snapshotNumber('H5.5')).toBe(5.5);
    expect(snapshotNumber('1,300')).toBe(1300);
    expect(snapshotNumber('1.2K')).toBe(1200);
    expect(snapshotNumber('-3.5')).toBe(-3.5);
    expect(snapshotNumber(12)).toBe(12);
    expect(snapshotNumber('n/a')).toBeUndefined();
    expect(snapshotNumber(undefined)).toBeUndefined();
    expect(ibkrAvailability('RpB')).toBe('realtime');
    expect(ibkrAvailability('DpB')).toBe('delayed');
    expect(ibkrAvailability('N')).toBe('not_subscribed');
    expect(ibkrAvailability(undefined)).toBe('unknown');
  });

  it('maps history bars (ms or seconds)', () => {
    const bars = (f('history-es-5m.json') as { data: unknown[] }).data;
    expect(ibkrCandle(bars[0])).toEqual({ time: Date.UTC(2026, 11, 3, 23, 45), open: 6795, high: 6798, low: 6795, close: 6797.25, volume: 1210 });
    expect(ibkrCandle({ o: 1, h: 2, l: 0.5, c: 1.5, t: 1796341500 })?.time).toBe(1796341500000);
    expect(ibkrCandle({ o: 1, h: 2, l: 0.5, c: 1.5, t: 1796341500000 })?.volume).toBe(0);
    expect(ibkrCandle({ o: 'x', h: 2, l: 0.5, c: 1.5, t: 1 })).toBeUndefined();
    expect(ibkrCandle(null)).toBeUndefined();
  });

  it('picks a futures contract by expiry month, date or the nearest live one', () => {
    const rows = (f('futures-es.json') as { ES: unknown[] }).ES;
    expect(pickFuture(rows, instrument('ES@2027-03'), '2026-12-04')).toEqual({ conid: 620731015, expiry: '2027-03-19' });
    expect(pickFuture(rows, instrument('ES@2026-12-18'), '2026-12-04')?.conid).toBe(495512563);
    expect(pickFuture(rows, instrument('ES', { assetClass: 'future' }), '2026-12-04')?.conid).toBe(495512563);
    expect(pickFuture(rows, instrument('ES', { assetClass: 'future' }), '2026-12-19')?.conid).toBe(620731015);
    expect(pickFuture(rows, instrument('ES@2028-12'), '2026-12-04')).toBeUndefined();
  });

  it('reads contract info in snake_case and camelCase', () => {
    expect(parseInfo(495512563, f('contract-info-es.json') as Record<string, unknown>)).toEqual({
      conid: 495512563,
      secType: 'FUT',
      multiplier: 50,
      expiry: '2026-12-18',
      exchange: 'CME',
      description: 'E-mini S&P 500',
    });
    expect(parseInfo(265598, f('contract-info-aapl.json') as Record<string, unknown>)).toMatchObject({ secType: 'STK', multiplier: 1, exchange: 'SMART' });
    expect(parseInfo(1, { secType: 'FUT', maturityDate: '20270319', multiplier: '20' })).toMatchObject({ multiplier: 20, expiry: '2027-03-19' });
    // A future with no multiplier must not be valued as 1.
    expect(parseInfo(1, { instrument_type: 'FUT' }).multiplier).toBeNaN();
  });
});

describe('ibkr: gateway', () => {
  it('refuses a gateway that is not on this machine', () => {
    expect(() => new IbkrGateway({ baseUrl: 'https://gateway.example.com:5000/v1/api' })).toThrow(InvalidArgumentError);
    expect(() => new IbkrGateway({ baseUrl: 'not a url' })).toThrow(InvalidArgumentError);
    expect(new IbkrGateway({ baseUrl: 'https://127.0.0.1:5000/v1/api/' }).baseUrl).toBe('https://127.0.0.1:5000/v1/api');
  });

  it('opens the session once and picks the selected account', async () => {
    const { gateway, calls } = gw(session());
    expect(await gateway.ready()).toEqual({ accounts: ['DU1234567'], selectedAccount: 'DU1234567', isPaper: true });
    expect(await gateway.account()).toBe('DU1234567');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST https://localhost:5000/v1/api/iserver/auth/status', 'GET https://localhost:5000/v1/api/iserver/accounts']);
  });

  it('starts the brokerage session when the gateway is logged in but not authenticated', async () => {
    const { gateway, calls } = gw([
      { match: '/iserver/auth/status', body: { authenticated: false, connected: true, competing: false } },
      { match: '/iserver/auth/ssodh/init', body: { authenticated: true, connected: true } },
      ...session(),
    ]);
    expect((await gateway.ready()).accounts).toEqual(['DU1234567']);
    expect(calls[1]).toMatchObject({ method: 'POST', body: JSON.stringify({ publish: true, compete: true }) });
  });

  it('explains how to log in when nobody is', async () => {
    const { gateway } = gw([
      { match: '/iserver/auth/status', body: { authenticated: false, connected: false, competing: true }, repeat: true },
      { match: '/iserver/auth/ssodh/init', status: 401, body: '' },
    ]);
    await expect(gateway.ready()).rejects.toThrow(AuthenticationError);
    await expect(gateway.ready()).rejects.toThrow(/log in.*another session/);
  });

  it('maps 401 and error bodies', async () => {
    const { gateway } = gw([
      { match: '/tickle', status: 401, body: '' },
      { match: '/iserver/auth/status', body: { error: 'gateway busy' } },
    ]);
    await expect(gateway.tickle()).rejects.toThrow(AuthenticationError);
    await expect(gateway.authStatus()).rejects.toThrow(ProviderError);
  });

  it('refuses an account that is not on the login', async () => {
    const m = mockFetch(session());
    const gateway = new IbkrGateway({ fetch: m.fetch, clock: instantClock(NOW), accountId: 'DU9999999' });
    await expect(gateway.account()).rejects.toThrow(/not available/);
  });

  it('resolves a US stock and caches it', async () => {
    const { gateway, calls } = gw([...session(), { match: '/trsrv/stocks?symbols=AAPL', body: f('stocks.json') }]);
    const c = await gateway.contract('AAPL');
    expect(c).toMatchObject({ conid: 265598, secType: 'STK', multiplier: 1, exchange: 'NASDAQ', description: 'APPLE INC' });
    expect(await gateway.contract('aapl')).toBe(c);
    expect(gateway.known(265598)?.instrument.symbol).toBe('AAPL');
    expect(calls.filter((x) => x.url.includes('/trsrv/stocks'))).toHaveLength(1);
  });

  it('resolves a future by expiry month with its multiplier', async () => {
    const { gateway, calls } = gw([...session(), ...ES]);
    const c = await gateway.contract('ES@2026-12');
    expect(c).toMatchObject({ conid: 495512563, secType: 'FUT', multiplier: 50, expiry: '2026-12-18', exchange: 'CME' });
    expect(calls.map((x) => x.url)).toContain('https://localhost:5000/v1/api/iserver/secdef/search?symbol=ES&secType=FUT');
  });

  it('lists futures nearest first', async () => {
    const { gateway } = gw([...session(), { match: '/trsrv/futures?symbols=ES', body: f('futures-es.json') }]);
    expect(await gateway.futures('es')).toEqual([
      { conid: 495512563, expiry: '2026-12-18', symbol: 'ES@2026-12' },
      { conid: 620731015, expiry: '2027-03-19', symbol: 'ES@2027-03' },
      { conid: 649180695, expiry: '2027-06-18', symbol: 'ES@2027-06' },
    ]);
  });

  it('searches underlyings', async () => {
    const { gateway } = gw([...session(), { match: '/iserver/secdef/search', body: f('secdef-search-es.json') }]);
    expect(await gateway.search('ES')).toEqual([{ conid: 11004968, symbol: 'ES', secTypes: ['IND', 'FUT', 'FOP'], description: 'E-mini S&P 500 - CME', months: ['DEC26', 'MAR27', 'JUN27'] }]);
  });

  it('takes a conid as native and asks for one for other asset classes', async () => {
    const { gateway } = gw([...session(), { match: '/iserver/contract/265598/info', body: f('contract-info-aapl.json') }]);
    expect(await gateway.contract(instrument('AAPL', { native: '265598' }))).toMatchObject({ conid: 265598, secType: 'STK' });
    await expect(gateway.contract('BTC/USD')).rejects.toThrow(NotSupportedError);
    await expect(gateway.contract(instrument('X', { native: 'abc' }))).rejects.toThrow(InvalidArgumentError);
  });

  it('rebuilds instruments from rows', async () => {
    const { gateway } = gw([]);
    expect(await gateway.instrumentOf(265598, { symbol: 'AAPL', secType: 'STK' })).toMatchObject({ symbol: 'AAPL', assetClass: 'stock', native: '265598' });
    expect(await gateway.instrumentOf(495512563, { symbol: 'ES', secType: 'FUT', expiry: '2026-12-18' })).toMatchObject({ symbol: 'ES@2026-12', assetClass: 'future' });
    expect(await gateway.instrumentOf(12087792, { symbol: 'EUR.USD', secType: 'CASH' })).toMatchObject({ symbol: 'EUR/USD', assetClass: 'forex' });
  });
});

describe('ibkr: market data', () => {
  it('pages history backwards with direction -1', async () => {
    const m = mockFetch([...session(), ...ES, { match: '/iserver/marketdata/history', body: f('history-es-5m.json') }, { match: '/iserver/marketdata/history', body: { data: [] }, repeat: true }]);
    const p = new IbkrProvider({ fetch: m.fetch, clock: instantClock(NOW) });
    const candles = await p.getCandles('ES@2026-12', '5m', { to: Date.UTC(2026, 11, 4), limit: 2 });
    expect(candles.map((c) => c.time)).toEqual([Date.UTC(2026, 11, 3, 23, 50), Date.UTC(2026, 11, 3, 23, 55)]);
    const first = new URL(m.calls.find((c) => c.url.includes('/history'))!.url);
    expect(Object.fromEntries(first.searchParams)).toEqual({ conid: '495512563', bar: '5min', period: '3d', startTime: '20261204-00:00:00', direction: '-1', outsideRth: 'true' });
  });

  it('pages history forwards with direction 1 and stops at the end', async () => {
    const m = mockFetch([...session(), ...ES, { match: '/iserver/marketdata/history', body: f('history-es-5m.json'), repeat: true }]);
    const p = new IbkrProvider({ fetch: m.fetch, clock: instantClock(NOW), outsideRth: false });
    const candles = await p.getCandles('ES@2026-12', '5m', { from: Date.UTC(2026, 11, 3, 23, 50), to: Date.UTC(2026, 11, 4) });
    expect(candles.map((c) => c.close)).toEqual([6801.25, 6799.5]);
    const urls = m.calls.filter((c) => c.url.includes('/history')).map((c) => new URL(c.url).searchParams);
    expect(urls[0]!.get('direction')).toBe('1');
    expect(urls[0]!.get('startTime')).toBe('20261203-23:50:00');
    expect(urls[0]!.get('outsideRth')).toBe('false');
  });

  it('asks the snapshot again after the pre-flight', async () => {
    const m = mockFetch([
      ...session(),
      { match: '/trsrv/stocks', body: f('stocks.json') },
      { match: '/iserver/marketdata/snapshot', body: f('snapshot-preflight.json') },
      { match: '/iserver/marketdata/snapshot', body: f('snapshot.json') },
    ]);
    const clock = instantClock(NOW);
    const p = new IbkrProvider({ fetch: m.fetch, clock });
    const q = await p.getQuote('AAPL');
    expect(q).toMatchObject({ bid: 168.41, ask: 168.42, bidSize: 1300, askSize: 600, last: 168.42, time: 1712596911593, availability: 'realtime' });
    expect(new URL(m.calls.at(-1)!.url).searchParams.get('fields')).toBe('31,84,85,86,88,6509');
    expect(clock.slept).toContain(500);
  });

  it('falls back to the last price and explains a missing subscription', () => {
    const inst = instrument('ES@2026-12');
    expect(parseSnapshot(inst, { '31': 'C6800.25', '6509': 'DpB' }, NOW)).toMatchObject({ bid: 6800.25, ask: 6800.25, time: NOW, availability: 'delayed' });
    expect(() => parseSnapshot(inst, { '6509': 'N' })).toThrow(/no market data subscription/);
  });

  it('has no live trades and is a built-in provider', () => {
    const p = createProvider('ibkr', { fetch: mockFetch([]).fetch } as never);
    expect(p.id).toBe('ibkr');
    expect(p.capabilities.candleTimeframes).toContain('5m');
    expect(() => p.streamTrades('AAPL')).toThrow(NotSupportedError);
  });
});

const order = (r: Parameters<typeof normalizeRequest>[0]) => normalizeRequest({ clientOrderId: 'tw-1', ...r }, () => 'day');

describe('ibkr-paper: mappings (documentation examples)', () => {
  it('builds order bodies for each order type', () => {
    expect(ibkrOrderBody(order({ instrument: 'AAPL', side: 'buy', size: 5 }), 'DU1', 265598, false)).toEqual({
      acctId: 'DU1',
      conid: 265598,
      orderType: 'MKT',
      side: 'BUY',
      quantity: 5,
      tif: 'DAY',
      cOID: 'tw-1',
    });
    expect(ibkrOrderBody(order({ instrument: 'AAPL', side: 'sell', size: 5, limitPrice: 150, timeInForce: 'gtc' }), 'DU1', 265598, false)).toMatchObject({ orderType: 'LMT', side: 'SELL', price: 150, tif: 'GTC' });
    expect(ibkrOrderBody(order({ instrument: 'AAPL', side: 'sell', size: 5, stopPrice: 140 }), 'DU1', 265598, false)).toMatchObject({ orderType: 'STP', price: 140 });
    const stl = ibkrOrderBody(order({ instrument: 'AAPL', side: 'sell', size: 5, stopPrice: 140, limitPrice: 139 }), 'DU1', 265598, false);
    expect(stl).toMatchObject({ orderType: 'STP LMT', price: 139, auxPrice: 140 });
    expect(ibkrOrderBody(order({ instrument: 'ES@2026-12', side: 'buy', size: 1 }), 'DU1', 495512563, true)).toMatchObject({ manualIndicator: false, quantity: 1 });
  });

  it('maps order types and statuses', () => {
    expect(['LIMIT', 'Limit', 'LMT', 'MARKET', 'STOP', 'STP', 'Stop Limit', 'STP LMT'].map(ibkrOrderType)).toEqual(['limit', 'limit', 'limit', 'market', 'stop', 'stop', 'stop_limit', 'stop_limit']);
    const st = f('order-status.json') as Record<string, unknown>;
    const aapl = instrument('AAPL');
    expect(ibkrOrder(st, aapl)).toMatchObject({ broker: 'ibkr-paper', id: '1234567890', side: 'buy', type: 'limit', status: 'open', timeInForce: 'gtc', size: 5, filledSize: 0, limitPrice: 150 });
    const [row, es] = (f('orders.json') as { orders: Record<string, unknown>[] }).orders;
    expect(ibkrOrder(row!, aapl)).toMatchObject({ clientOrderId: 'tw-aapl-1', status: 'open', limitPrice: 150, createdAt: 1702317649000 });
    expect(ibkrOrder(es!, instrument('ES@2026-12'))).toMatchObject({ side: 'sell', type: 'market', status: 'filled', filledSize: 1, avgFillPrice: 6801.25 });
    expect(ibkrOrder({ ...row!, filledQuantity: 2 }, aapl).status).toBe('partially_filled');
    expect(ibkrOrder({ ...row!, status: 'PreSubmitted' }, aapl).status).toBe('pending');
    expect(ibkrOrder({ ...row!, status: 'Cancelled' }, aapl).status).toBe('canceled');
    expect(ibkrOrder({ ...row!, status: 'Inactive' }, aapl).status).toBe('rejected');
    expect(ibkrOrder({ ...row!, origOrderType: 'STP LMT', price: '139', auxPrice: '140' }, aapl)).toMatchObject({ limitPrice: 139, stopPrice: 140 });
    expect(() => ibkrOrder({}, aapl)).toThrow(ProviderError);
  });

  it('maps positions, the account summary and fills', () => {
    const [aaplRow, esRow] = f('positions.json') as Record<string, unknown>[];
    expect(ibkrPosition(aaplRow!, instrument('AAPL'))).toEqual({ broker: 'ibkr-paper', instrument: instrument('AAPL'), size: 5, avgPrice: 150, marketValue: 952.5, unrealizedPnl: 202.5 });
    expect(ibkrPosition(esRow!, instrument('ES@2026-12'))).toMatchObject({ size: -1, avgPrice: 6801.25 });
    expect(ibkrAccount(f('summary.json'))).toEqual({ broker: 'ibkr-paper', paper: true, currency: 'USD', equity: 1000123.45, cash: 999170.95, buyingPower: 3876543.21 });
    expect(() => ibkrAccount({})).toThrow(ProviderError);
    const [t] = f('trades.json') as Record<string, unknown>[];
    expect(ibkrFill(t!, instrument('AAPL'))).toEqual({ provider: 'ibkr-paper', instrument: instrument('AAPL'), time: 1702317649000, side: 'buy', price: 192.26, size: 5, fee: 1.01, feeAsset: 'USD', id: '0000e0d5.6576fd38.01.01' });
    expect(ibkrFill({}, instrument('AAPL'))).toBeUndefined();
  });
});

function paper(routes: Route[], opts: { onReply?: (m: string[]) => boolean } = {}) {
  const m = mockFetch(routes);
  const broker = new IbkrPaperBroker({ fetch: m.fetch, clock: instantClock(NOW), ...opts });
  return { broker, calls: m.calls };
}

describe('ibkr-paper: broker', () => {
  it('is a paper broker on the local gateway', () => {
    const b = createBroker('ibkr-paper', { fetch: mockFetch([]).fetch } as never);
    expect(b).toBeInstanceOf(IbkrPaperBroker);
    expect(b).toMatchObject({ id: 'ibkr-paper', environment: 'paper', host: 'localhost' });
  });

  it('refuses a live account before any order call', async () => {
    const { broker, calls } = paper(session(false));
    await expect(broker.placeOrder(broker.normalize({ instrument: 'AAPL', side: 'buy', size: 1 }))).rejects.toMatchObject({ reason: 'live' });
    await expect(broker.getPositions()).rejects.toBeInstanceOf(OrderRefusedError);
    expect(calls.some((c) => c.url.includes('/orders') || c.url.includes('/portfolio'))).toBe(false);
  });

  it('falls back to the DU prefix when isPaper is missing', async () => {
    const { broker } = paper([{ match: '/iserver/auth/status', body: f('auth-status.json') }, { match: '/iserver/accounts', body: { accounts: ['U1'], selectedAccount: 'U1' } }]);
    await expect(broker.paperAccount()).rejects.toMatchObject({ reason: 'live' });
    const ok = paper(session());
    expect(await ok.broker.paperAccount()).toBe('DU1234567');
  });

  it('refuses what it cannot place', () => {
    const { broker } = paper([]);
    expect(() => broker.normalize({ instrument: 'BTC/USD', side: 'buy', size: 1 })).toThrow(NotSupportedError);
    expect(() => broker.normalize({ instrument: instrument('ES', { assetClass: 'future' }), side: 'buy', size: 1 })).toThrow(/ES@2026-12/);
    expect(() => broker.normalize({ instrument: 'AAPL', side: 'buy', notional: 100 })).toThrow(NotSupportedError);
    expect(() => broker.normalize({ instrument: 'AAPL', side: 'buy', size: 1, timeInForce: 'fok' })).toThrow(NotSupportedError);
  });

  it('places an order, confirms the IBKR prompt and reads the order back', async () => {
    const replies: string[][] = [];
    const { broker, calls } = paper(
      [
        ...session(),
        { match: '/trsrv/stocks', body: f('stocks.json') },
        { match: '/iserver/account/DU1234567/orders', body: f('order-reply.json') },
        { match: '/iserver/reply/07a13a5a-4a48-44a5-bb25-5ab37b79186c', body: f('order-placed.json') },
        { match: '/iserver/account/order/status/1234567890', body: f('order-status.json') },
      ],
      { onReply: (m) => (replies.push(m), true) },
    );
    const o = await broker.placeOrder(broker.normalize({ instrument: 'AAPL', side: 'buy', size: 5, limitPrice: 150, timeInForce: 'gtc', clientOrderId: 'tw-aapl-1' }));
    expect(o).toMatchObject({ id: '1234567890', status: 'open', limitPrice: 150, instrument: { symbol: 'AAPL' } });
    expect(replies[0]![0]).toMatch(/Percentage constraint/);
    const post = calls.find((c) => c.url.endsWith('/iserver/account/DU1234567/orders'))!;
    expect(JSON.parse(post.body!)).toEqual({ orders: [{ acctId: 'DU1234567', conid: 265598, orderType: 'LMT', side: 'BUY', quantity: 5, tif: 'GTC', cOID: 'tw-aapl-1', price: 150 }] });
    expect(calls.find((c) => c.url.includes('/iserver/reply/'))!.body).toBe('{"confirmed":true}');
  });

  it('cancels the order when the prompt is refused', async () => {
    const { broker, calls } = paper(
      [
        ...session(),
        { match: '/trsrv/stocks', body: f('stocks.json') },
        { match: '/iserver/account/DU1234567/orders', body: f('order-reply.json') },
        { match: '/iserver/reply/', body: [] },
      ],
      { onReply: () => false },
    );
    await expect(broker.placeOrder(broker.normalize({ instrument: 'AAPL', side: 'buy', size: 5, limitPrice: 150 }))).rejects.toMatchObject({ reason: 'not_confirmed' });
    expect(calls.at(-1)!.body).toBe('{"confirmed":false}');
  });

  it('sends futures with manualIndicator and cancels them with the CME fields', async () => {
    const { broker, calls } = paper([
      ...session(),
      ...ES,
      { match: '/iserver/account/DU1234567/orders', body: [{ order_id: '1234567891', order_status: 'PreSubmitted' }] },
      { match: '/iserver/account/order/status/1234567891', body: { order_id: 1234567891, conid: 495512563, symbol: 'ES', side: 'S', order_type: 'MARKET', order_status: 'PreSubmitted', total_size: '1.0', cum_fill: '0.0', sec_type: 'FUT' }, repeat: true },
      { match: /\/iserver\/account\/DU1234567\/order\/1234567891\?/, body: { msg: 'Request was submitted', order_id: 1234567891 } },
    ]);
    const o = await broker.placeOrder(broker.normalize({ instrument: 'ES@2026-12', side: 'sell', size: 1 }));
    expect(o).toMatchObject({ status: 'pending', instrument: { symbol: 'ES@2026-12' } });
    expect(JSON.parse(calls.find((c) => c.method === 'POST' && c.url.endsWith('/orders'))!.body!).orders[0]).toMatchObject({ conid: 495512563, manualIndicator: false, side: 'SELL' });
    await broker.cancelOrder({ id: '1234567891' });
    const del = new URL(calls.find((c) => c.method === 'DELETE')!.url);
    expect(Object.fromEntries(del.searchParams)).toEqual({ manualIndicator: 'false', extOperator: 'tickwire' });
  });

  it('lists orders, positions, the account and fills', async () => {
    const { broker } = paper([
      ...session(),
      { match: '/iserver/account/orders', body: { orders: [], snapshot: false } },
      { match: '/iserver/account/orders', body: f('orders.json'), repeat: true },
      { match: '/iserver/contract/495512563/info', body: f('contract-info-es.json') },
      { match: '/portfolio/accounts', body: [{ id: 'DU1234567' }] },
      { match: '/portfolio/DU1234567/positions/0', body: f('positions.json') },
      { match: '/portfolio/DU1234567/summary', body: f('summary.json') },
      { match: '/iserver/account/trades', body: f('trades.json') },
    ]);
    const open = await broker.listOrders();
    expect(open.map((o) => o.clientOrderId)).toEqual(['tw-aapl-1']);
    expect((await broker.listOrders({ status: 'closed' })).map((o) => o.instrument.symbol)).toEqual(['ES@2026-12']);
    const pos = await broker.getPositions();
    expect(pos.map((p) => [p.instrument.symbol, p.size])).toEqual([
      ['AAPL', 5],
      ['ES@2026-12', -1],
    ]);
    expect((await broker.getAccount()).equity).toBe(1000123.45);
    expect(await broker.fills({ from: 0, to: Date.now() })).toHaveLength(1);
  });
});

describe('ibkr-paper: guard', () => {
  it('values a futures order with the contract multiplier', async () => {
    const routes: Route[] = [
      ...session(),
      ...ES,
      { match: '/iserver/marketdata/snapshot', body: [{ conid: 495512563, '31': '6800.00', '84': '6799.75', '86': '6800.00', '85': '12', '88': '9', '6509': 'DpB' }], repeat: true },
    ];
    const fetch: FetchLike = mockFetch(routes).fetch;
    const g = guard(new IbkrPaperBroker({ fetch, clock: instantClock(NOW) }), { instruments: ['ES@2026-12'], maxOrderNotional: 100_000, stateDir: false, clock: instantClock(NOW) });
    const e = await g.placeOrder({ instrument: 'ES@2026-12', side: 'buy', size: 1 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(OrderRefusedError);
    expect((e as OrderRefusedError).reason).toBe('notional');
    expect((e as Error).message).toMatch(/340000/);
  });

  it('refuses a future whose multiplier is unknown', async () => {
    const routes: Route[] = [
      ...session(),
      { match: '/iserver/secdef/search', body: [] },
      { match: '/trsrv/futures', body: f('futures-es.json') },
      { match: '/iserver/contract/495512563/info', body: { instrument_type: 'FUT' } },
      { match: '/iserver/marketdata/snapshot', body: [{ conid: 495512563, '31': '6800', '84': '6799.75', '86': '6800' }], repeat: true },
    ];
    const g = guard(new IbkrPaperBroker({ fetch: mockFetch(routes).fetch, clock: instantClock(NOW) }), { instruments: ['ES@2026-12'], maxOrderNotional: 1e9, stateDir: false, clock: instantClock(NOW) });
    await expect(g.preview({ instrument: 'ES@2026-12', side: 'buy', size: 1 })).rejects.toMatchObject({ reason: 'price_unknown' });
  });
});
