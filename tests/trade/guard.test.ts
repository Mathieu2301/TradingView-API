import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  engageKillSwitch,
  guard,
  instrument,
  InvalidArgumentError,
  OrderRefusedError,
  releaseKillSwitch,
  type Account,
  type Broker,
  type GuardEvent,
  type GuardOptions,
  type NormalizedOrder,
  type Order,
  type OrderRequest,
  type Position,
} from '../../src/index.js';
import { normalizeRequest } from '../../src/trade/common.js';
import { instantClock } from '../helpers.js';

/** In-memory sandbox broker: fills market orders at the quote, keeps limit orders open. */
class FakeBroker implements Broker {
  readonly id = 'fake-paper';
  environment: 'paper' | 'testnet' = 'paper';
  host = 'paper-api.alpaca.markets';
  orders: Order[] = [];
  positions: Position[] = [];
  account: Account = { broker: 'fake-paper', paper: true, currency: 'USD', equity: 10_000, cash: 10_000, dayStartEquity: 10_000 };
  prices: Record<string, { bid: number; ask: number }> = { 'BTC/USD': { bid: 50_000, ask: 50_010 }, AAPL: { bid: 199, ask: 200 }, 'ETH/USD': { bid: 3000, ask: 3001 } };
  placed = 0;
  tested = 0;
  canceledAll = 0;

  normalize(request: OrderRequest): NormalizedOrder {
    return normalizeRequest(request, (_t, crypto) => (crypto ? 'gtc' : 'day'));
  }
  async placeOrder(o: NormalizedOrder): Promise<Order> {
    this.placed++;
    const market = o.type === 'market';
    const order: Order = {
      broker: this.id,
      id: String(this.orders.length + 1),
      clientOrderId: o.clientOrderId,
      instrument: o.instrument,
      side: o.side,
      type: o.type,
      status: market ? 'filled' : 'open',
      ...(o.size !== undefined ? { size: o.size } : {}),
      ...(o.limitPrice !== undefined ? { limitPrice: o.limitPrice } : {}),
      filledSize: market ? (o.size ?? 0) : 0,
      createdAt: 0,
    };
    this.orders.push(order);
    return order;
  }
  async testOrder() {
    this.tested++;
  }
  async getOrder(ref: { id?: string; clientOrderId?: string }) {
    return this.orders.find((o) => o.id === ref.id || o.clientOrderId === ref.clientOrderId);
  }
  async listOrders() {
    return this.orders.filter((o) => o.status === 'open');
  }
  async cancelOrder() {
    return undefined;
  }
  async cancelAll() {
    const n = this.orders.filter((o) => o.status === 'open').length;
    for (const o of this.orders) if (o.status === 'open') o.status = 'canceled';
    this.canceledAll++;
    return n;
  }
  async getPositions() {
    return this.positions;
  }
  async getAccount() {
    return this.account;
  }
  async quote(i: string | { symbol: string }) {
    const q = this.prices[typeof i === 'string' ? i : i.symbol];
    if (!q) throw new Error('no quote');
    return q;
  }
  async fills() {
    return [];
  }
}

const NOW = Date.UTC(2026, 11, 4, 12);
const base: GuardOptions = { instruments: ['BTC/USD', 'AAPL'], maxOrderNotional: 1000, stateDir: false, clock: instantClock(NOW) };

async function refusal(p: Promise<unknown>): Promise<OrderRefusedError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(OrderRefusedError);
  return e as OrderRefusedError;
}

describe('guard: sandbox only', () => {
  it('refuses a broker that is not a paper or testnet one', () => {
    const b = new FakeBroker();
    (b as { environment: string }).environment = 'live';
    expect(() => guard(b, base)).toThrow(OrderRefusedError);
    const c = new FakeBroker();
    c.host = 'api.alpaca.markets';
    expect(() => guard(c, base)).toThrow(/not a paper or testnet endpoint/);
  });

  it('needs instruments and a maximum order value', () => {
    expect(() => guard(new FakeBroker(), { ...base, instruments: [] })).toThrow(InvalidArgumentError);
    expect(() => guard(new FakeBroker(), { ...base, maxOrderNotional: 0 })).toThrow(InvalidArgumentError);
    expect(() => guard(new FakeBroker(), { ...base, maxOrderNotional: undefined as unknown as number })).toThrow(InvalidArgumentError);
    expect(() => guard(new FakeBroker(), { ...base, maxOrdersPerDay: 1.5 })).toThrow(InvalidArgumentError);
  });
});

describe('guard: limits', () => {
  it('places an order inside every limit', async () => {
    const b = new FakeBroker();
    const r = await guard(b, base).placeOrder({ instrument: 'AAPL', side: 'buy', size: 2 });
    expect(r.status).toBe('placed');
    if (r.status === 'placed') expect(r.proposal).toMatchObject({ price: 200, size: 2, notional: 400, position: { before: 0, after: 2 }, dayPnl: 0 });
    expect(b.placed).toBe(1);
  });

  it('refuses instruments that are not allowed', async () => {
    const b = new FakeBroker();
    expect((await refusal(guard(b, base).placeOrder({ instrument: 'ETH/USD', side: 'buy', size: 0.01 }))).reason).toBe('instrument');
    expect(b.placed).toBe(0);
  });

  it('values market orders at the ask or bid, limit orders at their limit', async () => {
    const b = new FakeBroker();
    const g = guard(b, base);
    expect((await refusal(g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 5.01 }))).reason).toBe('notional'); // 5.01 × 200 ask
    expect((await refusal(g.placeOrder({ instrument: 'BTC/USD', side: 'buy', notional: 1500 }))).reason).toBe('notional');
    expect((await g.preview({ instrument: 'AAPL', side: 'buy', size: 10, limitPrice: 99 })).notional).toBe(990);
    expect((await g.preview({ instrument: 'BTC/USD', side: 'buy', notional: 500 })).size).toBeCloseTo(500 / 50_010, 10);
    b.positions = [{ broker: b.id, instrument: instrument('AAPL'), size: 10 }];
    expect((await g.preview({ instrument: 'AAPL', side: 'sell', size: 4 })).price).toBe(199);
    expect(b.placed).toBe(0);
  });

  it('refuses when there is no price to value a market order', async () => {
    const b = new FakeBroker();
    b.prices = {};
    expect((await refusal(guard(b, base).placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 }))).reason).toBe('price_unknown');
  });

  it('caps the order size', async () => {
    const g = guard(new FakeBroker(), { ...base, maxOrderSize: 1 });
    expect((await refusal(g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 2 }))).reason).toBe('size');
  });

  it('caps the position, counting open orders, and always lets a position shrink', async () => {
    const b = new FakeBroker();
    const g = guard(b, { ...base, maxPosition: 5 });
    b.positions = [{ broker: b.id, instrument: instrument('AAPL'), size: 3 }];
    await g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1, limitPrice: 150 }); // open: 3 held + 1 pending
    expect((await refusal(g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 2 }))).reason).toBe('position');
    b.positions = [{ broker: b.id, instrument: instrument('AAPL'), size: 9 }];
    expect((await g.placeOrder({ instrument: 'AAPL', side: 'sell', size: 2 })).status).toBe('placed');
  });

  it('caps the position value', async () => {
    const b = new FakeBroker();
    b.positions = [{ broker: b.id, instrument: instrument('BTC/USD'), size: 0.015 }];
    const g = guard(b, { ...base, maxPositionNotional: 1000 });
    expect((await refusal(g.placeOrder({ instrument: 'BTC/USD', side: 'buy', notional: 300 }))).reason).toBe('position');
    expect((await g.placeOrder({ instrument: 'BTC/USD', side: 'buy', notional: 200 })).status).toBe('placed');
  });

  it('matches crypto holdings by base asset (a spot balance has no quote)', async () => {
    const b = new FakeBroker();
    b.positions = [{ broker: b.id, instrument: instrument('BTC/USDT'), size: 0.01 }];
    const p = await guard(b, base).preview({ instrument: 'BTC/USD', side: 'sell', size: 0.01 });
    expect(p.position).toEqual({ before: 0.01, after: 0 });
  });

  it('refuses shorts unless allowed, and never on crypto', async () => {
    const b = new FakeBroker();
    expect((await refusal(guard(b, base).placeOrder({ instrument: 'AAPL', side: 'sell', size: 1 }))).reason).toBe('short');
    expect((await guard(b, { ...base, allowShort: true }).placeOrder({ instrument: 'AAPL', side: 'sell', size: 1 })).status).toBe('placed');
    expect((await refusal(guard(b, { ...base, allowShort: true }).placeOrder({ instrument: 'BTC/USD', side: 'sell', size: 0.001 }))).reason).toBe('short');
  });

  it('stops growing positions once the daily loss limit is hit, but lets them shrink', async () => {
    const b = new FakeBroker();
    b.account = { ...b.account, equity: 9_700, dayStartEquity: 10_000 };
    b.positions = [{ broker: b.id, instrument: instrument('AAPL'), size: 4 }];
    const g = guard(b, { ...base, dailyLossLimit: 300 });
    const e = await refusal(g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 }));
    expect(e.reason).toBe('daily_loss');
    expect(e.message).toMatch(/300/);
    expect((await g.placeOrder({ instrument: 'AAPL', side: 'sell', size: 4 })).status).toBe('placed');
  });

  it('uses the first equity seen today when the broker gives no day start', async () => {
    const b = new FakeBroker();
    b.account = { broker: b.id, paper: true, currency: 'USDT', equity: 10_000, cash: 10_000 };
    const clock = instantClock(NOW);
    const g = guard(b, { ...base, dailyLossLimit: 100, clock });
    await g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 });
    b.account = { ...b.account, equity: 9_850 };
    expect((await refusal(g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 }))).reason).toBe('daily_loss');
    await clock.sleep(24 * 3600_000); // next UTC day: the counter starts again from 9 850
    expect((await g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 })).status).toBe('placed');
  });

  it('caps the number of orders per day', async () => {
    const b = new FakeBroker();
    const g = guard(b, { ...base, maxOrdersPerDay: 2 });
    await g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 });
    await g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 });
    expect((await refusal(g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 }))).reason).toBe('daily_orders');
    expect(b.placed).toBe(2);
  });
});

describe('guard: confirmation, dry run, idempotency', () => {
  it('asks for confirmation with the full proposal', async () => {
    const b = new FakeBroker();
    const seen: unknown[] = [];
    const no = guard(b, { ...base, confirm: (p) => (seen.push(p), false) });
    expect((await refusal(no.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 }))).reason).toBe('not_confirmed');
    expect(seen[0]).toMatchObject({ broker: 'fake-paper', environment: 'paper', notional: 200, order: { side: 'buy', type: 'market' } });
    const yes = guard(b, { ...base, confirm: async () => true });
    expect((await yes.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 })).status).toBe('placed');
    expect(b.placed).toBe(1);
  });

  it('dry runs check everything, validate on the broker, send nothing', async () => {
    const b = new FakeBroker();
    const g = guard(b, { ...base, dryRun: true });
    const r = await g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 });
    expect(r.status).toBe('dry_run');
    expect(b.tested).toBe(1);
    expect(b.placed).toBe(0);
    expect((await refusal(g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 50 }))).reason).toBe('notional');
  });

  it('returns the existing order when a client id is reused', async () => {
    const b = new FakeBroker();
    const g = guard(b, base);
    const first = await g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1, clientOrderId: 'plan-42' });
    const again = await g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1, clientOrderId: 'plan-42' });
    expect(again.status).toBe('existing');
    if (first.status === 'placed' && again.status === 'existing') expect(again.order.id).toBe(first.order.id);
    expect(b.placed).toBe(1);
    await expect(g.preview({ instrument: 'AAPL', side: 'buy', size: 1, clientOrderId: 'plan-42' })).rejects.toThrow(/already exists/);
  });
});

describe('guard: kill switch and journal on disk', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tickwire-guard-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('kill refuses every new order on every guard sharing the directory and cancels open orders', async () => {
    const b = new FakeBroker();
    const events: GuardEvent[] = [];
    const g1 = guard(b, { ...base, stateDir: dir, onEvent: (e) => events.push(e) });
    const g2 = guard(new FakeBroker(), { ...base, stateDir: dir });
    await g1.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1, limitPrice: 150 });
    expect(await g1.kill('trader said stop')).toEqual({ canceled: 1 });
    expect(await g2.killed()).toBe(true);
    expect((await refusal(g2.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 }))).reason).toBe('kill_switch');
    await g2.resume();
    expect((await g1.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 })).status).toBe('placed');
    expect(events.map((e) => e.action)).toEqual(['placed', 'kill', 'placed']);
    const journal = (await readFile(join(dir, 'journal.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as GuardEvent);
    expect(journal.map((e) => e.action)).toEqual(['placed', 'kill', 'refused', 'resume', 'placed']);
    expect(journal[2]).toMatchObject({ reason: 'kill_switch', broker: 'fake-paper' });
  });

  it('the kill switch can be set from outside (a human, a cron) and counts orders across processes', async () => {
    await engageKillSwitch('manual', dir);
    const g = guard(new FakeBroker(), { ...base, stateDir: dir, maxOrdersPerDay: 1 });
    expect(await g.killed()).toBe(true);
    await releaseKillSwitch(dir);
    await g.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 });
    const again = guard(new FakeBroker(), { ...base, stateDir: dir, maxOrdersPerDay: 1 });
    expect((await refusal(again.placeOrder({ instrument: 'AAPL', side: 'buy', size: 1 }))).reason).toBe('daily_orders');
    const daily = JSON.parse(await readFile(join(dir, 'daily.json'), 'utf8')) as Record<string, { orders: number }>;
    expect(daily['fake-paper']!.orders).toBe(1);
  });
});
