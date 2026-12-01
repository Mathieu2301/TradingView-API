import { InvalidArgumentError } from './errors.js';
import type { AssetClass, Instrument } from './types.js';

export interface InstrumentOptions {
  /** Force the asset class (default: `crypto` for `BASE/QUOTE`, `stock` otherwise). */
  assetClass?: AssetClass;
  /** Provider-native symbol, bypassing the provider's own translation. */
  native?: string;
}

/**
 * Build an instrument from its canonical symbol: `BTC/USD`, `eth/usdt`, `AAPL`.
 * Symbols are upper-cased.
 */
export function instrument(symbol: string | Instrument, options: InstrumentOptions = {}): Instrument {
  if (typeof symbol !== 'string') return symbol;
  const clean = symbol.trim().toUpperCase();
  if (!/^[A-Z0-9.\-_]+(\/[A-Z0-9.\-_]+)?$/.test(clean)) {
    throw new InvalidArgumentError(`Invalid instrument "${symbol}" (expected BASE/QUOTE like BTC/USD, or a ticker like AAPL)`);
  }
  const [base, quote] = clean.split('/') as [string, string | undefined];
  const assetClass = options.assetClass ?? (quote ? 'crypto' : 'stock');
  return {
    symbol: clean,
    base,
    quote: quote ?? 'USD',
    assetClass,
    ...(options.native !== undefined ? { native: options.native } : {}),
  };
}

/** Accepts an instrument or a symbol string. */
export type InstrumentLike = Instrument | string;
