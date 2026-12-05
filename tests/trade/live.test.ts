import { describe, expect, it } from 'vitest';
import {
  AlpacaLiveBroker,
  AlpacaPaperBroker,
  AuthenticationError,
  BinanceLiveBroker,
  BinanceTestnetBroker,
  createBroker,
  guard,
  IbkrLiveBroker,
  IbkrPaperBroker,
  InvalidArgumentError,
  LIVE_BROKER_IDS,
  LIVE_HOSTS,
  OrderRefusedError,
  type GuardOptions,
} from '../../src/index.js';
import { fixture, instantClock, mockFetch, type Route } from '../helpers.js';

const NOW = Date.UTC(2026, 11, 4, 12);
const alpacaKeys = { keyId: 'AKLIVE', secretKey: 'secret' };
const binanceKeys = { apiKey: 'live', apiSecret: 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j' };
const liveLimits: GuardOptions = { instruments: ['AAPL'], maxOrderNotional: 1000, maxOrderSize: 5, dailyLossLimit: 1e9, live: true, stateDir: false, clock: instantClock(NOW) };

describe('live brokers', () => {
  it('point at the live hosts with their own keys', () => {
    expect(LIVE_HOSTS).toEqual(['api.alpaca.markets', 'api.binance.com', 'api.jup.ag', 'api-fxtrade.oanda.com']);
    expect(LIVE_BROKER_IDS).toEqual(['alpaca-live', 'binance-live', 'ibkr-live', 'oanda-live', 'solana-live']);
    const a = createBroker('alpaca-live', alpacaKeys);
    expect(a).toBeInstanceOf(AlpacaLiveBroker);
    expect(a).toMatchObject({ id: 'alpaca-live', environment: 'live', host: 'api.alpaca.markets' });
    expect(new BinanceLiveBroker(binanceKeys)).toMatchObject({ id: 'binance-live', environment: 'live', host: 'api.binance.com' });
    expect(new IbkrLiveBroker({ fetch: mockFetch([]).fetch })).toMatchObject({ id: 'ibkr-live', environment: 'live', host: 'localhost' });
  });

  it('read live keys from their own variables, never the paper or read-only ones', () => {
    const saved = { ...process.env };
    try {
      process.env.APCA_API_KEY_ID = 'PK';
      process.env.APCA_API_SECRET_KEY = 's';
      process.env.BINANCE_API_KEY = 'ro';
      process.env.BINANCE_API_SECRET = 'ro';
      delete process.env.ALPACA_LIVE_API_KEY_ID;
      delete process.env.BINANCE_TRADE_API_KEY;
      expect(() => new AlpacaLiveBroker()).toThrow(/ALPACA_LIVE_API_KEY_ID/);
      expect(() => new BinanceLiveBroker()).toThrow(/BINANCE_TRADE_API_KEY/);
      expect(() => new AlpacaLiveBroker()).toThrow(AuthenticationError);
    } finally {
      process.env = saved;
    }
  });

  it('refuse a host that is not their live endpoint, and sandboxes still refuse live hosts', () => {
    expect(() => new AlpacaLiveBroker({ ...alpacaKeys, baseUrl: 'https://paper-api.alpaca.markets' })).toThrow(InvalidArgumentError);
    expect(() => new BinanceLiveBroker({ ...binanceKeys, baseUrl: 'https://example.com' })).toThrow(InvalidArgumentError);
    expect(() => new AlpacaPaperBroker({ ...alpacaKeys, baseUrl: 'https://api.alpaca.markets' })).toThrow(OrderRefusedError);
    expect(() => new BinanceTestnetBroker({ ...binanceKeys, baseUrl: 'https://api.binance.com' })).toThrow(OrderRefusedError);
  });
});

describe('guard: live trading is opt-in', () => {
  const broker = () => new AlpacaLiveBroker(alpacaKeys);

  it('refuses a live broker unless the limits say live: true', () => {
    const { live: _live, ...sandboxLimits } = liveLimits;
    expect(() => guard(broker(), sandboxLimits)).toThrow(OrderRefusedError);
    expect(() => guard(broker(), { ...liveLimits, live: false })).toThrow(/live: true/);
  });

  it('needs a daily loss limit and a size limit on a live account', () => {
    expect(() => guard(broker(), { ...liveLimits, dailyLossLimit: undefined as unknown as number })).toThrow(InvalidArgumentError);
    expect(() => guard(broker(), { ...liveLimits, maxOrderSize: undefined as unknown as number })).toThrow(/maxOrderSize/);
    expect(guard(broker(), liveLimits).broker.environment).toBe('live');
  });

  it('places a live order within the limits, without asking for confirmation', async () => {
    const routes: Route[] = [
      { match: '/v2/positions', body: [] },
      { match: '/v2/account', body: fixture('trade/alpaca-account.json') },
      { match: '/v2/orders', body: [] },
      { match: '/v2/orders', body: fixture('trade/alpaca-order.json') },
    ];
    const m = mockFetch(routes);
    const g = guard(new AlpacaLiveBroker({ ...alpacaKeys, fetch: m.fetch }), liveLimits);
    const r = await g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 2, limitPrice: 150 });
    expect(r.status).toBe('placed');
    if (r.status === 'placed') {
      expect(r.order.broker).toBe('alpaca-live');
      expect(r.proposal.environment).toBe('live');
    }
    expect(m.calls.every((c) => c.url.startsWith('https://api.alpaca.markets/') || c.url.startsWith('https://data.alpaca.markets/'))).toBe(true);
    await expect(g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 6, limitPrice: 100 })).rejects.toMatchObject({ reason: 'size' });
  });

  it('reports the live account as not paper', async () => {
    const m = mockFetch([{ match: '/v2/account', body: fixture('trade/alpaca-account.json') }]);
    const a = await new AlpacaLiveBroker({ ...alpacaKeys, fetch: m.fetch }).getAccount();
    expect(a).toMatchObject({ broker: 'alpaca-live', paper: false });
  });
});

describe('ibkr: paper and live usernames', () => {
  const session: Route[] = [
    { match: '/iserver/auth/status', body: fixture('ibkr/auth-status.json') },
    { match: '/iserver/accounts', body: { accounts: ['U7654321'], selectedAccount: 'U7654321', isPaper: false } },
  ];

  it('ibkr-paper refuses a live login, ibkr-live accepts it', async () => {
    const paper = new IbkrPaperBroker({ fetch: mockFetch(session).fetch, clock: instantClock(NOW) });
    await expect(paper.paperAccount()).rejects.toMatchObject({ reason: 'live' });
    const live = new IbkrLiveBroker({ fetch: mockFetch([...session, { match: '/portfolio/accounts', body: [] }, { match: '/portfolio/U7654321/summary', body: fixture('ibkr/summary.json') }]).fetch, clock: instantClock(NOW) });
    expect(await live.getAccount()).toMatchObject({ broker: 'ibkr-live', paper: false, equity: 1000123.45 });
  });
});
