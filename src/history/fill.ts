import { InvalidArgumentError } from '../core/errors.js';
import { instrument as toInstrument } from '../core/instrument.js';
import type { AssetClass, Instrument } from '../core/types.js';

/**
 * One execution of one of the trader's orders, the same shape whatever the venue or the source (API or CSV).
 * A partially filled order gives several fills with the same `orderId`.
 */
export interface Fill {
  /** Venue the fill comes from (`binance`, `coinbase`, `kraken`, `alpaca`, or what a CSV mapping says). */
  provider: string;
  /** `BASE/QUOTE` for crypto, ticker for stocks. */
  instrument: Instrument;
  /** Execution time, ms since the Unix epoch (UTC). */
  time: number;
  side: 'buy' | 'sell';
  /** Execution price, in the quote currency. */
  price: number;
  /** Quantity in base units (shares for stocks), always positive. */
  size: number;
  /** Fee paid, in `feeAsset` (0 when the venue reports none). */
  fee: number;
  /** Asset the fee was paid in (`USDT`, `BNB`…). Undefined when unknown. */
  feeAsset?: string;
  /** Trade or execution id on the venue. */
  id?: string;
  orderId?: string;
  liquidity?: 'maker' | 'taker';
}

/** Common options of the API importers. */
export interface FillQuery {
  /** Start: a time, or a duration back from now (`90d`, `1y`). Default: everything the venue returns. */
  from?: number | string | Date;
  /** End (default: now). */
  to?: number | string | Date;
  signal?: AbortSignal;
  /** Called after each page, to report progress on long imports. */
  onPage?: (page: { fills: number; total: number }) => void;
}

/** Usual quote currencies, most common first. */
export const QUOTES: readonly string[] = ['FDUSD', 'USDT', 'USDC', 'TUSD', 'BUSD', 'DAI', 'USD', 'EUR', 'GBP', 'JPY', 'CAD', 'CHF', 'AUD', 'TRY', 'BRL', 'BTC', 'ETH', 'BNB'];
const ALIASES: Record<string, string> = { XBT: 'BTC', XDG: 'DOGE' };

/** Venue asset code to its common name (`XBT` → `BTC`; with `kraken`, `XXBT` → `BTC` and `ZUSD` → `USD`). */
export function assetName(code: string, kraken = false): string {
  let c = code.trim().toUpperCase();
  if (kraken && /^[XZ][A-Z]{3}$/.test(c)) c = c.slice(1);
  return ALIASES[c] ?? c;
}

export interface VenueSymbolOptions {
  assetClass?: AssetClass;
  /** Kraken's legacy asset codes (`XXBTZUSD`, `XETHZEUR`). */
  kraken?: boolean;
}

/**
 * Split a venue symbol into an instrument: `BTC-USD`, `BTC/USD`, `BTC_USD`, `BTCUSDT`, `XXBTZUSD`; with
 * `assetClass: 'forex'`, `EURUSD`; futures (`ES@2026-12`, or any symbol with `assetClass: 'future'`) are kept whole.
 * Concatenated symbols are split on a known quote currency; pass `BASE/QUOTE` when it is ambiguous.
 */
export function parseVenueSymbol(symbol: string, options: VenueSymbolOptions = {}): Instrument {
  const { assetClass, kraken = false } = options;
  const s = symbol.trim().toUpperCase();
  if (s.includes('@') || assetClass === 'future') return toInstrument(s, { assetClass: 'future' });
  const parts = s.split(/[-/_ ]/).filter(Boolean);
  if (parts.length === 2) return toInstrument(`${assetName(parts[0]!, kraken)}/${assetName(parts[1]!, kraken)}`, { assetClass: assetClass ?? 'crypto' });
  if (assetClass === 'stock') return toInstrument(s, { assetClass });
  if (assetClass === 'forex') {
    if (!/^[A-Z]{6}$/.test(s)) throw new InvalidArgumentError(`Cannot split "${symbol}" into a currency pair: pass it as BASE/QUOTE`);
    return toInstrument(`${s.slice(0, 3)}/${s.slice(3)}`, { assetClass });
  }
  const legacy = kraken ? /^([XZ][A-Z]{3})([XZ][A-Z]{3})$/.exec(s) : null;
  if (legacy) return toInstrument(`${assetName(legacy[1]!, true)}/${assetName(legacy[2]!, true)}`, { assetClass: 'crypto' });
  for (const q of QUOTES) {
    if (s.length > q.length + 1 && s.endsWith(q)) return toInstrument(`${assetName(s.slice(0, -q.length))}/${q}`, { assetClass: 'crypto' });
  }
  if (s.endsWith('XBT')) return toInstrument(`${assetName(s.slice(0, -3))}/BTC`, { assetClass: 'crypto' });
  if (assetClass === 'crypto') throw new InvalidArgumentError(`Cannot split "${symbol}" into BASE/QUOTE: pass it as BASE/QUOTE`);
  return toInstrument(s, { assetClass: 'stock' });
}

/** Sort fills by time (then id), and drop exact duplicates (same provider and id), e.g. after two overlapping imports. */
export function sortFills(fills: Iterable<Fill>): Fill[] {
  const seen = new Set<string>();
  const out: Fill[] = [];
  for (const f of fills) {
    if (f.id !== undefined) {
      const key = `${f.provider}\u0000${f.instrument.symbol}\u0000${f.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(f);
  }
  return out.sort((a, b) => a.time - b.time || (a.id ?? '').localeCompare(b.id ?? '', 'en', { numeric: true }));
}
