import { InvalidArgumentError } from '../core/errors.js';
import type { Provider } from '../core/provider.js';
import { defineProvider, type ProviderDefinition } from './define.js';

/** Builds a provider; receives the options passed to `createProvider`. */
export type ProviderFactory = (options: Record<string, unknown>) => Provider;

const BUILT_IN = new Set(['binance', 'coinbase', 'kraken', 'alpaca', 'ibkr']);
const factories = new Map<string, ProviderFactory>();

function isProvider(value: unknown): value is Provider {
  return typeof value === 'object' && value !== null && 'capabilities' in value && 'getCandles' in value;
}

/**
 * Make a custom source available by id everywhere a provider id is accepted: `createProvider`, trade context,
 * the command line (`--plugin`). Accepts a provider, a definition for `defineProvider`, or a factory.
 * Built-in ids cannot be replaced; registering an id again replaces the previous registration.
 */
export function registerProvider(source: Provider | ProviderDefinition | ProviderFactory, id?: string): string {
  let factory: ProviderFactory;
  let key: string;
  if (typeof source === 'function') {
    if (!id) throw new InvalidArgumentError('registerProvider(factory, id): the id is required with a factory');
    factory = source;
    key = id;
  } else {
    const provider = isProvider(source) ? source : defineProvider(source);
    factory = () => provider;
    key = id ?? provider.id;
  }
  key = key.toLowerCase();
  if (BUILT_IN.has(key)) throw new InvalidArgumentError(`"${key}" is a built-in provider id: pick another id`);
  factories.set(key, factory);
  return key;
}

export function unregisterProvider(id: string): boolean {
  return factories.delete(id.toLowerCase());
}

/** Ids of the registered custom providers. */
export function registeredProviders(): string[] {
  return [...factories.keys()];
}

export function registeredFactory(id: string): ProviderFactory | undefined {
  return factories.get(id.toLowerCase());
}
