// Live checks against an OANDA fxTrade Practice account (play money). Opt-in only:
// TICKWIRE_LIVE=1 OANDA_PRACTICE_TOKEN=… npm run test:live reads candles, a quote, instruments and the fills;
// add TICKWIRE_LIVE_ORDERS=1 to also place one small EUR/USD limit order far below the market, read it back
// and cancel it.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { guard, importFills, isOrderOpen, OandaPracticeBroker, OandaProvider } from '../../src/index.js';

const reads = Boolean(process.env.TICKWIRE_LIVE && process.env.OANDA_PRACTICE_TOKEN);
const orders = reads && Boolean(process.env.TICKWIRE_LIVE_ORDERS);

describe.skipIf(!reads)('live oanda practice: market data and history', () => {
  it('reads candles, a quote and instruments', async () => {
    const p = new OandaProvider({ environment: 'practice' });
    const candles = await p.getCandles('XAU/USD', '1h', { limit: 30 });
    expect(candles.length).toBeGreaterThan(10);
    expect(candles.every((c, i) => i === 0 || c.time > candles[i - 1]!.time)).toBe(true);
    expect(candles.every((c) => c.time % 3_600_000 === 0)).toBe(true);
    const daily = await p.getCandles('EUR/USD', '1d', { limit: 5 });
    expect(daily.every((c) => c.time % 86_400_000 === 0)).toBe(true);
    const q = await p.getQuote('EUR/USD');
    expect(q.ask).toBeGreaterThanOrEqual(q.bid);
    const metals = await p.instruments('METAL');
    expect(metals.some((i) => i.name === 'XAU_USD')).toBe(true);
  }, 60_000);

  it('imports the account fills', async () => {
    const fills = await importFills('oanda-practice', { from: '30d' });
    expect(Array.isArray(fills)).toBe(true);
  }, 60_000);
});

describe.skipIf(!orders)('live oanda practice: orders', () => {
  it('places, reads back and cancels a guarded limit order', async () => {
    const raw = new OandaPracticeBroker();
    const { bid } = await raw.quote('EUR/USD');
    const price = Math.round(bid * 0.8 * 1e5) / 1e5;
    const g = guard(raw, { instruments: ['EUR/USD'], maxOrderNotional: 1000 * price * 1.01, stateDir: await mkdtemp(join(tmpdir(), 'tw-live-')) });
    const first = await g.placeOrder({ instrument: 'EUR/USD', side: 'buy', size: 1000, limitPrice: price, timeInForce: 'gtc' });
    expect(first.status).toBe('placed');
    if (first.status !== 'placed') return;
    const again = await g.placeOrder({ instrument: 'EUR/USD', side: 'buy', size: 1000, limitPrice: price, timeInForce: 'gtc', clientOrderId: first.order.clientOrderId });
    expect(again.status).toBe('existing');
    const read = await raw.getOrder({ id: first.order.id });
    expect(read && isOrderOpen(read)).toBe(true);
    const canceled = await raw.cancelOrder({ id: first.order.id });
    expect(canceled?.status).toBe('canceled');
    const account = await raw.getAccount();
    expect(account.paper).toBe(true);
  }, 60_000);
});
