import { InvalidArgumentError } from '../core/errors.js';
import { AlpacaPaperBroker, type AlpacaPaperOptions } from './alpaca.js';
import { BinanceTestnetBroker, type BinanceTestnetOptions } from './binance.js';
import { IbkrPaperBroker, type IbkrPaperOptions } from '../ibkr/broker.js';
import { AlpacaLiveBroker, BinanceLiveBroker, IbkrLiveBroker, OandaLiveBroker } from './live.js';
import { OandaPracticeBroker, type OandaBrokerOptions } from '../oanda/broker.js';
import { SolanaBroker, SolanaLiveBroker, type SolanaBrokerOptions, type SolanaLiveBrokerOptions } from '../solana/broker.js';
import type { Broker } from './types.js';

/** Sandbox brokers: no real money. */
export const SANDBOX_BROKER_IDS = ['alpaca-paper', 'binance-testnet', 'ibkr-paper', 'oanda-practice'] as const;
/** Real-money brokers: the guard only accepts them with `live: true` in the trader's limits. */
export const LIVE_BROKER_IDS = ['alpaca-live', 'binance-live', 'ibkr-live', 'oanda-live', 'solana-live'] as const;
/** Brokers that build transactions for the trader's own wallet to sign: nothing moves without that signature. */
export const UNSIGNED_BROKER_IDS = ['solana'] as const;
export const BROKER_IDS = [...SANDBOX_BROKER_IDS, ...LIVE_BROKER_IDS, ...UNSIGNED_BROKER_IDS] as const;
export type BrokerId = (typeof BROKER_IDS)[number];

export type BrokerOptions = AlpacaPaperOptions & BinanceTestnetOptions & IbkrPaperOptions & Omit<SolanaBrokerOptions, keyof IbkrPaperOptions> & Pick<SolanaLiveBrokerOptions, 'signer' | 'keyEnv'> &
  Pick<OandaBrokerOptions, 'token' | 'accountId'>;

const FACTORIES: Record<BrokerId, (options: BrokerOptions) => Broker> = {
  'alpaca-paper': (o) => new AlpacaPaperBroker(o),
  'binance-testnet': (o) => new BinanceTestnetBroker(o),
  'ibkr-paper': (o) => new IbkrPaperBroker(o),
  'alpaca-live': (o) => new AlpacaLiveBroker(o),
  'binance-live': (o) => new BinanceLiveBroker(o),
  'ibkr-live': (o) => new IbkrLiveBroker(o),
  'oanda-practice': (o) => new OandaPracticeBroker(o),
  'oanda-live': (o) => new OandaLiveBroker(o),
  'solana-live': (o) => new SolanaLiveBroker(o),
  solana: (o) => new SolanaBroker(o),
};

/** A broker by id, with keys from the environment unless given. */
export function createBroker(id: string, options: BrokerOptions = {}): Broker {
  const make = FACTORIES[id.toLowerCase() as BrokerId];
  if (!make) throw new InvalidArgumentError(`Unknown broker "${id}" (expected ${BROKER_IDS.join(', ')})`);
  return make(options);
}
