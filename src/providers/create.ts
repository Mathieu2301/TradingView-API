import { InvalidArgumentError } from '../core/errors.js';
import type { Provider } from '../core/provider.js';
import { AlpacaProvider, type AlpacaOptions } from './alpaca.js';
import { BinanceProvider } from './binance.js';
import { CoinbaseProvider } from './coinbase.js';
import { KrakenProvider } from './kraken.js';

export const PROVIDER_IDS = ['binance', 'coinbase', 'kraken', 'alpaca'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** A provider by id. Alpaca reads `APCA_API_KEY_ID` and `APCA_API_SECRET_KEY` unless keys are passed. */
export function createProvider(id: string, options: AlpacaOptions = {}): Provider {
  switch (id.toLowerCase()) {
    case 'binance':
      return new BinanceProvider(options);
    case 'coinbase':
      return new CoinbaseProvider(options);
    case 'kraken':
      return new KrakenProvider(options);
    case 'alpaca':
      return new AlpacaProvider(options);
    default:
      throw new InvalidArgumentError(`Unknown provider "${id}" (expected ${PROVIDER_IDS.join(', ')})`);
  }
}
