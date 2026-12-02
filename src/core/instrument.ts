import { InvalidArgumentError } from './errors.js';
import type { AssetClass, Instrument } from './types.js';

export interface InstrumentOptions {
  /**
   * Force the asset class. Default: `future` for `ROOT@YYYY-MM`, `crypto` for `BASE/QUOTE`, `stock` otherwise.
   * Forex pairs need `assetClass: 'forex'` (`EUR/USD` is also a crypto venue pair).
   */
  assetClass?: AssetClass;
  /** Provider-native symbol, bypassing the provider's own translation. */
  native?: string;
  /** Futures: contract month `YYYY-MM` or expiry date `YYYY-MM-DD`, same as `ES@2026-12`. */
  expiry?: string;
  /** Quote currency of a stock or future (default `USD`), e.g. `EUR` for a contract priced in euros. */
  quote?: string;
}

const SYMBOL = /^[A-Z0-9.\-_]+(\/[A-Z0-9.\-_]+)?(@\d{4}-\d{2}(-\d{2})?)?$/;
const EXPIRY = /^\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?$/;

function invalid(symbol: string, why = 'expected BASE/QUOTE like BTC/USD, a ticker like AAPL, or a future like ES@2026-12'): never {
  throw new InvalidArgumentError(`Invalid instrument "${symbol}" (${why})`);
}

function validate(symbol: string, p: { month?: string | undefined; expiry?: string | undefined; pairQuote?: string | undefined; assetClass: AssetClass }, options: InstrumentOptions): void {
  if (p.month && options.expiry && p.month !== options.expiry) invalid(symbol, `expiry ${options.expiry} differs from the symbol's`);
  if (p.expiry !== undefined && !EXPIRY.test(p.expiry)) invalid(symbol, `expiry must be YYYY-MM or YYYY-MM-DD, got ${p.expiry}`);
  if (p.expiry && p.assetClass !== 'future') invalid(symbol, 'only futures have an expiry');
  if ((p.assetClass === 'forex' || p.assetClass === 'crypto') && !p.pairQuote) invalid(symbol, `a ${p.assetClass} instrument is a BASE/QUOTE pair`);
  if (p.assetClass === 'future' && p.pairQuote) invalid(symbol, 'a future is written ROOT or ROOT@YYYY-MM');
  if (p.pairQuote && options.quote && options.quote.toUpperCase() !== p.pairQuote) invalid(symbol, `quote ${options.quote} differs from the pair's`);
}

/**
 * Build an instrument from its canonical symbol: `BTC/USD`, `eth/usdt`, `AAPL`, `ES@2026-12`, or
 * `instrument('EUR/USD', { assetClass: 'forex' })`. Symbols are upper-cased.
 */
export function instrument(symbol: string | Instrument, options: InstrumentOptions = {}): Instrument {
  if (typeof symbol !== 'string') return symbol;
  const clean = symbol.trim().toUpperCase();
  if (!SYMBOL.test(clean)) invalid(symbol);
  const [name, month] = clean.split('@') as [string, string | undefined];
  const [base, pairQuote] = name.split('/') as [string, string | undefined];
  const expiry = month ?? options.expiry;
  const assetClass = options.assetClass ?? (expiry ? 'future' : pairQuote ? 'crypto' : 'stock');
  validate(symbol, { month, expiry, pairQuote, assetClass }, options);
  return {
    symbol: expiry ? `${base}@${expiry}` : name,
    base,
    quote: pairQuote ?? options.quote?.toUpperCase() ?? 'USD',
    assetClass,
    ...(expiry ? { expiry } : {}),
    ...(options.native !== undefined ? { native: options.native } : {}),
  };
}

/** Accepts an instrument or a symbol string. */
export type InstrumentLike = Instrument | string;
