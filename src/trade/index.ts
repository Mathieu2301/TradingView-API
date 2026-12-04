import { InvalidArgumentError } from '../core/errors.js';
import { AlpacaPaperBroker, type AlpacaPaperOptions } from './alpaca.js';
import { BinanceTestnetBroker, type BinanceTestnetOptions } from './binance.js';
import type { Broker } from './types.js';

/** Brokers tickwire can place orders on. All are sandboxes: no real money. */
export const BROKER_IDS = ['alpaca-paper', 'binance-testnet'] as const;
export type BrokerId = (typeof BROKER_IDS)[number];

/** A broker by id, with keys from the environment unless given. */
export function createBroker(id: string, options: AlpacaPaperOptions & BinanceTestnetOptions = {}): Broker {
  switch (id.toLowerCase()) {
    case 'alpaca-paper':
      return new AlpacaPaperBroker(options);
    case 'binance-testnet':
      return new BinanceTestnetBroker(options);
    default:
      throw new InvalidArgumentError(`Unknown broker "${id}" (expected ${BROKER_IDS.join(' or ')}; only paper and testnet accounts are supported)`);
  }
}
