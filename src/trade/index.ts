import { InvalidArgumentError } from '../core/errors.js';
import { AlpacaPaperBroker, type AlpacaPaperOptions } from './alpaca.js';
import { BinanceTestnetBroker, type BinanceTestnetOptions } from './binance.js';
import { IbkrPaperBroker, type IbkrPaperOptions } from '../ibkr/broker.js';
import { AlpacaLiveBroker, BinanceLiveBroker, IbkrLiveBroker } from './live.js';
import type { Broker } from './types.js';

/** Sandbox brokers: no real money. */
export const SANDBOX_BROKER_IDS = ['alpaca-paper', 'binance-testnet', 'ibkr-paper'] as const;
/** Real-money brokers: the guard only accepts them with `live: true` in the trader's limits. */
export const LIVE_BROKER_IDS = ['alpaca-live', 'binance-live', 'ibkr-live'] as const;
export const BROKER_IDS = [...SANDBOX_BROKER_IDS, ...LIVE_BROKER_IDS] as const;
export type BrokerId = (typeof BROKER_IDS)[number];

const FACTORIES: Record<BrokerId, (options: AlpacaPaperOptions & BinanceTestnetOptions & IbkrPaperOptions) => Broker> = {
  'alpaca-paper': (o) => new AlpacaPaperBroker(o),
  'binance-testnet': (o) => new BinanceTestnetBroker(o),
  'ibkr-paper': (o) => new IbkrPaperBroker(o),
  'alpaca-live': (o) => new AlpacaLiveBroker(o),
  'binance-live': (o) => new BinanceLiveBroker(o),
  'ibkr-live': (o) => new IbkrLiveBroker(o),
};

/** A broker by id, with keys from the environment unless given. */
export function createBroker(id: string, options: AlpacaPaperOptions & BinanceTestnetOptions & IbkrPaperOptions = {}): Broker {
  const make = FACTORIES[id.toLowerCase() as BrokerId];
  if (!make) throw new InvalidArgumentError(`Unknown broker "${id}" (expected ${BROKER_IDS.join(', ')})`);
  return make(options);
}
