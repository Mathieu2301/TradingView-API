// Live checks of the order tools on the sandboxes (no real money). Opt-in only:
// TICKWIRE_LIVE=1 TICKWIRE_LIVE_ORDERS=1 npm run test:live, with BINANCE_TESTNET_API_KEY / _SECRET and/or
// the paper account's APCA_API_KEY_ID / APCA_API_SECRET_KEY. Places one small resting limit order far from the
// market, reads it back, then cancels it.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createBroker, guard, isOrderOpen, type BrokerId } from '../../src/index.js';

const enabled = Boolean(process.env.TICKWIRE_LIVE && process.env.TICKWIRE_LIVE_ORDERS);
const cases: [BrokerId, string, number, boolean][] = [
  ['binance-testnet', 'BTC/USDT', 0.001, enabled && Boolean(process.env.BINANCE_TESTNET_API_KEY)],
  ['alpaca-paper', 'BTC/USD', 0.001, enabled && Boolean(process.env.APCA_API_KEY_ID)],
];

for (const [id, symbol, size, on] of cases) {
  describe.skipIf(!on)(`live sandbox: ${id}`, () => {
    it('places, reads back and cancels a guarded limit order', async () => {
      const raw = createBroker(id);
      const { bid } = await raw.quote(symbol);
      const price = Math.round(bid * 0.8); // far below the market: rests on the book
      const g = guard(raw, { instruments: [symbol], maxOrderNotional: size * price * 1.01, stateDir: await mkdtemp(join(tmpdir(), 'tw-live-')) });
      const first = await g.placeOrder({ instrument: symbol, side: 'buy', size, limitPrice: price, timeInForce: 'gtc' });
      expect(first.status).toBe('placed');
      if (first.status !== 'placed') return;
      const again = await g.placeOrder({ instrument: symbol, side: 'buy', size, limitPrice: price, timeInForce: 'gtc', clientOrderId: first.order.clientOrderId });
      expect(again.status).toBe('existing');
      const read = await raw.getOrder({ id: first.order.id, instrument: symbol });
      expect(read && isOrderOpen(read)).toBe(true);
      const canceled = await raw.cancelOrder({ id: first.order.id, instrument: symbol });
      expect(canceled?.status === 'canceled' || canceled?.status === 'open').toBe(true);
      const account = await raw.getAccount();
      expect(account.paper).toBe(true);
      expect(account.equity).toBeGreaterThan(0);
    }, 60_000);
  });
}
