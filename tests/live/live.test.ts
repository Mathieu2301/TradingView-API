// Live checks against the real public APIs. Opt-in only: TICKWIRE_LIVE=1 npm run test:live
// Never run them on a schedule; they are for a manual check before a release.
import { describe, expect, it } from 'vitest';
import { AlpacaProvider, BinanceProvider, CoinbaseProvider, KrakenProvider, type Provider } from '../../src/index.js';
import { take } from '../helpers.js';

const live = Boolean(process.env.TICKWIRE_LIVE);
const alpaca = live && Boolean(process.env.APCA_API_KEY_ID && process.env.APCA_API_SECRET_KEY);

const cases: [string, () => Provider, string, boolean][] = [
  ['binance', () => new BinanceProvider(), 'BTC/USDT', live],
  ['coinbase', () => new CoinbaseProvider(), 'BTC/USD', live],
  ['kraken', () => new KrakenProvider(), 'BTC/USD', live],
  ['alpaca', () => new AlpacaProvider(), 'AAPL', alpaca],
];

for (const [name, make, symbol, enabled] of cases) {
  describe.skipIf(!enabled)(`live: ${name}`, () => {
    it('fetches recent hourly candles', async () => {
      const candles = await make().getCandles(symbol, '1h', { limit: 5 });
      expect(candles.length).toBeGreaterThan(0);
      expect(candles.length).toBeLessThanOrEqual(5);
      for (const c of candles) expect(c.high).toBeGreaterThanOrEqual(c.low);
    }, 30_000);

    it('fetches a quote', async () => {
      const q = await make().getQuote(symbol);
      expect(q.ask).toBeGreaterThan(0);
      expect(q.bid).toBeGreaterThan(0);
    }, 30_000);

    it.skipIf(name === 'alpaca')('streams a trade', async () => {
      const [trade] = await take(make().streamTrades(symbol), 1);
      expect(trade!.price).toBeGreaterThan(0);
    }, 60_000);
  });
}
