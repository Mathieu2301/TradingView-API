import { InvalidArgumentError } from '../../core/errors.js';
import type { InstrumentLike } from '../../core/instrument.js';
import type { Fill } from '../fill.js';
import { alpacaFills, type AlpacaFillsOptions } from './alpaca.js';
import { binanceConvertFills, type BinanceConvertFillsOptions } from './binance-convert.js';
import { binanceFills, type BinanceFillsOptions } from './binance.js';
import { coinbaseFills, type CoinbaseFillsOptions } from './coinbase.js';
import type { ImportOptions } from './common.js';
import { krakenFills, type KrakenFillsOptions } from './kraken.js';

export type ImportFillsOptions = ImportOptions & {
  /** Needed by Binance and Coinbase, which return fills one pair at a time; a filter for `binance-convert`. */
  instruments?: InstrumentLike[];
} & Partial<Omit<BinanceFillsOptions & BinanceConvertFillsOptions & CoinbaseFillsOptions & KrakenFillsOptions & AlpacaFillsOptions, 'instruments'>>;

/**
 * The trader's fills from a venue, with their own read-only API key (read from the environment by default:
 * `BINANCE_API_KEY`/`BINANCE_API_SECRET`, `COINBASE_API_KEY`/`COINBASE_API_SECRET`/`COINBASE_API_PASSPHRASE`,
 * `KRAKEN_API_KEY`/`KRAKEN_API_SECRET`, `APCA_API_KEY_ID`/`APCA_API_SECRET_KEY`). `binance` reads spot trades,
 * `binance-convert` the conversions made with Binance Convert (same key).
 */
export function importFills(venue: string, options: ImportFillsOptions = {}): Promise<Fill[]> {
  const needInstruments = () => {
    if (!options.instruments?.length) throw new InvalidArgumentError(`${venue}: pass instruments (e.g. ['BTC/USDT'], or --symbols on the command line): this venue returns fills one pair at a time`);
    return options.instruments;
  };
  switch (venue.toLowerCase()) {
    case 'binance':
      return binanceFills({ ...options, instruments: needInstruments() });
    case 'binance-convert':
      return binanceConvertFills(options);
    case 'coinbase':
      return coinbaseFills({ ...options, instruments: needInstruments() });
    case 'kraken':
      return krakenFills(options);
    case 'alpaca':
      return alpacaFills(options);
    default:
      throw new InvalidArgumentError(`Unknown venue "${venue}" (expected binance, binance-convert, coinbase, kraken, alpaca, or a CSV file)`);
  }
}
