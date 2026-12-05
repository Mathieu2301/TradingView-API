import { InvalidArgumentError } from '../../core/errors.js';
import type { InstrumentLike } from '../../core/instrument.js';
import type { Fill } from '../fill.js';
import { alpacaFills, type AlpacaFillsOptions } from './alpaca.js';
import { binanceConvertFills, type BinanceConvertFillsOptions } from './binance-convert.js';
import { binanceFills, type BinanceFillsOptions } from './binance.js';
import { coinbaseFills, type CoinbaseFillsOptions } from './coinbase.js';
import type { ImportOptions } from './common.js';
import { krakenFills, type KrakenFillsOptions } from './kraken.js';
import { AlpacaPaperBroker } from '../../trade/alpaca.js';
import { BinanceTestnetBroker } from '../../trade/binance.js';
import { solanaFills, type SolanaFillsOptions } from '../../solana/history.js';
import { oandaFills, type OandaFillsOptions } from '../../oanda/history.js';

export type ImportFillsOptions = ImportOptions & {
  /** Needed by Binance and Coinbase, which return fills one pair at a time; a filter for `binance-convert`. */
  instruments?: InstrumentLike[];
} & Partial<Omit<BinanceFillsOptions & BinanceConvertFillsOptions & CoinbaseFillsOptions & KrakenFillsOptions & AlpacaFillsOptions, 'instruments'>> &
  Pick<SolanaFillsOptions, 'address' | 'tokens' | 'rpcUrl' | 'maxTransactions' | 'quoteAssets'> &
  Pick<OandaFillsOptions, 'token' | 'accountId'>;

/** Reads a venue's fills; receives the options given to `importFills`. */
export type FillSource = (options: ImportFillsOptions) => Promise<Fill[]>;

const BUILT_IN_VENUES = ['binance', 'binance-convert', 'coinbase', 'kraken', 'alpaca', 'alpaca-paper', 'binance-testnet', 'solana', 'oanda', 'oanda-practice'];
const fillSources = new Map<string, FillSource>();

/**
 * Add a venue to `importFills` and `tickwire trades import`: a broker or exchange tickwire does not cover.
 * The function returns the trader's fills; `from`, `to` and `instruments` are passed through.
 */
export function registerFillSource(venue: string, source: FillSource): void {
  const key = venue.toLowerCase();
  if (BUILT_IN_VENUES.includes(key)) throw new InvalidArgumentError(`"${key}" is a built-in venue: pick another name`);
  fillSources.set(key, source);
}

export function unregisterFillSource(venue: string): boolean {
  return fillSources.delete(venue.toLowerCase());
}

/** Built-in venues and those added with `registerFillSource`. */
export function fillVenues(): string[] {
  return [...BUILT_IN_VENUES, ...fillSources.keys()];
}

/**
 * The trader's fills from a venue, with their own read-only API key (read from the environment by default:
 * `BINANCE_API_KEY`/`BINANCE_API_SECRET`, `COINBASE_API_KEY`/`COINBASE_API_SECRET`/`COINBASE_API_PASSPHRASE`,
 * `KRAKEN_API_KEY`/`KRAKEN_API_SECRET`, `APCA_API_KEY_ID`/`APCA_API_SECRET_KEY`). `binance` reads spot trades,
 * `binance-convert` the conversions made with Binance Convert (same key). `alpaca-paper` and `binance-testnet`
 * read the sandbox accounts the order tools trade on (`BINANCE_TESTNET_API_KEY` / `_SECRET`). `solana` reads the swaps of a
 * wallet from public chain data (`address` or `SOLANA_WALLET_ADDRESS`, no key). `oanda` reads the live fxTrade account
 * (`OANDA_LIVE_TOKEN`), `oanda-practice` the practice one (`OANDA_PRACTICE_TOKEN`). Other venues: `registerFillSource`.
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
    case 'alpaca-paper':
      return new AlpacaPaperBroker(options).fills(options);
    case 'binance-testnet':
      return new BinanceTestnetBroker(options).fills({ ...options, instruments: needInstruments() });
    case 'solana':
      return solanaFills(options as SolanaFillsOptions);
    case 'oanda':
      return oandaFills({ ...options, environment: 'live' });
    case 'oanda-practice':
      return oandaFills({ ...options, environment: 'practice' });
    default: {
      const source = fillSources.get(venue.toLowerCase());
      if (source) return source(options);
      throw new InvalidArgumentError(`Unknown venue "${venue}" (expected ${fillVenues().join(', ')}, or a CSV file)`);
    }
  }
}
