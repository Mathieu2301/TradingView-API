import { registeredFactory, registeredProviders } from '../connect/registry.js';
import { InvalidArgumentError } from '../core/errors.js';
import type { Provider } from '../core/provider.js';
import { AlpacaProvider, type AlpacaOptions } from './alpaca.js';
import { BinanceProvider } from './binance.js';
import { CoinbaseProvider } from './coinbase.js';
import { KrakenProvider } from './kraken.js';
import { IbkrProvider } from '../ibkr/provider.js';
import { JupiterProvider } from '../solana/jupiter.js';
import { OandaProvider } from '../oanda/provider.js';

export const PROVIDER_IDS = ['binance', 'coinbase', 'kraken', 'alpaca', 'ibkr', 'jupiter', 'oanda'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** `true` for a built-in id or one added with `registerProvider`. */
export function hasProvider(id: string): boolean {
  return (PROVIDER_IDS as readonly string[]).includes(id.toLowerCase()) || registeredFactory(id) !== undefined;
}

/**
 * A provider by id: a built-in one, or a custom source added with `registerProvider`.
 * Alpaca reads `APCA_API_KEY_ID` and `APCA_API_SECRET_KEY` unless keys are passed; `ibkr` talks to the local
 * Client Portal Gateway (`IBKR_GATEWAY_URL`); `jupiter` gives Solana token prices (`JUPITER_API_KEY` optional);
 * `oanda` reads forex and metals with `OANDA_PRACTICE_TOKEN` (or `OANDA_LIVE_TOKEN` with `OANDA_ENVIRONMENT=live`).
 */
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
    case 'ibkr':
      return new IbkrProvider(options.clock ? { clock: options.clock } : {});
    case 'jupiter':
      return new JupiterProvider({ ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.clock ? { clock: options.clock } : {}) });
    case 'oanda':
      return new OandaProvider({ ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.clock ? { clock: options.clock } : {}) });
    default: {
      const factory = registeredFactory(id);
      if (factory) return factory(options as Record<string, unknown>);
      const known = [...PROVIDER_IDS, ...registeredProviders()];
      throw new InvalidArgumentError(`Unknown provider "${id}" (expected ${known.join(', ')}, or register yours with registerProvider)`);
    }
  }
}
