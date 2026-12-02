import type { Instrument } from '../core/types.js';
import { sortFills, type Fill } from './fill.js';

/** A fill, or the part of one that belongs to a trip (a fill that flips the position is split in two). */
export interface TripFill extends Fill {
  /** Fee of this part converted to the quote currency, or undefined when it could not be converted. */
  quoteFee: number | undefined;
}

/** From a flat position to a long or short one and back to flat, on one instrument. */
export interface RoundTrip {
  /** `BTC/USDT#3`: instrument and rank of the trip on it, stable for a given history. */
  id: string;
  provider: string;
  instrument: Instrument;
  side: 'long' | 'short';
  entryTime: number;
  exitTime: number;
  durationMs: number;
  entries: TripFill[];
  exits: TripFill[];
  /** Size-weighted average entry and exit prices. */
  entryPrice: number;
  exitPrice: number;
  /** Total size entered (= total size exited). */
  size: number;
  /** Largest position held during the trip, in base units. */
  maxSize: number;
  /** P&L before fees, in the quote currency. */
  grossPnl: number;
  /** Fees in the quote currency (only the fees that could be converted). */
  fees: number;
  /** grossPnl - fees. */
  pnl: number;
  /** pnl / entry notional (size × entryPrice): comparable across instruments. */
  return: number;
  /** Number of fee amounts that could not be converted to the quote currency (see `feeValue`). */
  unpricedFees: number;
}

/** A position still open at the end of the history. */
export interface OpenPosition {
  provider: string;
  instrument: Instrument;
  side: 'long' | 'short';
  since: number;
  /** Current size, in base units. */
  size: number;
  entryPrice: number;
  entries: TripFill[];
  exits: TripFill[];
}

export interface RoundTripOptions {
  /**
   * Allow short positions. Default: `true` for stocks, forex and futures, `false` for crypto (spot accounts cannot short):
   * without shorts, a sell while flat is an exit of a position bought before the history starts,
   * and is reported in `unmatched`.
   */
  allowShort?: boolean | ((instrument: Instrument) => boolean);
  /**
   * Fee of a fill in its quote currency. Default: fees in the quote are kept, fees in the base asset are
   * multiplied by the price, others (BNB…) are left out and counted in `unpricedFees`.
   * A fee in the base asset also changes the position by its amount (a buy of 1 BTC with a 0.001 BTC fee holds 0.999).
   */
  feeValue?: (fill: Fill) => number | undefined;
}

export interface RoundTripResult {
  /** Closed trips, ordered by exit time. */
  trips: RoundTrip[];
  /** Positions still open at the end. */
  open: OpenPosition[];
  /** Fills (or parts) that close a position opened before the history starts. */
  unmatched: TripFill[];
}

/** Relative tolerance under which a position counts as flat (float dust from partial fills). */
const EPS = 1e-9;

export function defaultFeeValue(fill: Fill): number | undefined {
  if (fill.fee === 0) return 0;
  const asset = fill.feeAsset;
  if (asset === undefined || asset === fill.instrument.quote) return fill.fee;
  if (asset === fill.instrument.base) return fill.fee * fill.price;
  return undefined;
}

interface Book {
  side: 'long' | 'short';
  size: number;
  maxSize: number;
  entries: TripFill[];
  exits: TripFill[];
}

function part(fill: Fill, size: number, feeValue: (f: Fill) => number | undefined): TripFill {
  const ratio = fill.size === 0 ? 0 : size / fill.size;
  const fee = fill.fee * ratio;
  const q = feeValue(fill);
  return { ...fill, size, fee, quoteFee: q === undefined ? undefined : q * ratio };
}

const sum = (fills: TripFill[], f: (x: TripFill) => number) => fills.reduce((a, x) => a + f(x), 0);
const avgPrice = (fills: TripFill[]) => {
  const size = sum(fills, (f) => f.size);
  return size === 0 ? 0 : sum(fills, (f) => f.size * f.price) / size;
};

function closeTrip(book: Book, first: Fill, rank: number): RoundTrip {
  const { entries, exits, side } = book;
  const size = sum(entries, (f) => f.size);
  const entryPrice = avgPrice(entries);
  const exitPrice = avgPrice(exits);
  const all = [...entries, ...exits];
  const grossPnl = (side === 'long' ? 1 : -1) * (sum(exits, (f) => f.size * f.price) - sum(entries, (f) => f.size * f.price));
  const fees = sum(all, (f) => f.quoteFee ?? 0);
  const entryTime = entries[0]!.time;
  const exitTime = exits[exits.length - 1]!.time;
  const pnl = grossPnl - fees;
  return {
    id: `${first.instrument.symbol}#${rank}`,
    provider: first.provider,
    instrument: first.instrument,
    side,
    entryTime,
    exitTime,
    durationMs: exitTime - entryTime,
    entries,
    exits,
    entryPrice,
    exitPrice,
    size,
    maxSize: book.maxSize,
    grossPnl,
    fees,
    pnl,
    return: size * entryPrice === 0 ? 0 : pnl / (size * entryPrice),
    unpricedFees: all.filter((f) => f.quoteFee === undefined).length,
  };
}

/**
 * A fee paid in the base asset changes the position: buying 1 BTC with a 0.001 BTC fee leaves 0.999 BTC to sell.
 * The fill's size becomes that net change, and the fee is still valued at the fill price, so P&L stays exact.
 */
function netOfBaseFee(fill: Fill): Fill {
  if (fill.fee === 0 || fill.feeAsset !== fill.instrument.base || fill.feeAsset === fill.instrument.quote) return fill;
  const size = fill.side === 'buy' ? fill.size - fill.fee : fill.size + fill.fee;
  return size > 0 ? { ...fill, size } : fill;
}

interface Ledger {
  book: Book | undefined;
  rank: number;
  shorts: boolean;
}

/** Apply one fill to one instrument's ledger; returns the trips it closes. */
function apply(ledger: Ledger, fill: Fill, feeValue: (f: Fill) => number | undefined, unmatched: TripFill[]): RoundTrip[] {
  const closed: RoundTrip[] = [];
  let remaining = fill.size;
  const tolerance = Math.max(fill.size, ledger.book?.maxSize ?? 0) * EPS;
  while (remaining > tolerance) {
    const book = ledger.book;
    const opening = fill.side === 'buy' ? 'long' : 'short';
    if (!book) {
      if (opening === 'short' && !ledger.shorts) {
        unmatched.push(part(fill, remaining, feeValue));
        return closed;
      }
      ledger.book = { side: opening, size: remaining, maxSize: remaining, entries: [part(fill, remaining, feeValue)], exits: [] };
      return closed;
    }
    if (book.side === opening) {
      book.entries.push(part(fill, remaining, feeValue));
      book.size += remaining;
      book.maxSize = Math.max(book.maxSize, book.size);
      return closed;
    }
    const used = Math.min(remaining, book.size);
    book.exits.push(part(fill, used, feeValue));
    book.size -= used;
    remaining -= used;
    if (book.size <= Math.max(book.maxSize, fill.size) * EPS) {
      closed.push(closeTrip(book, fill, ++ledger.rank));
      ledger.book = undefined;
    }
  }
  return closed;
}

/**
 * Rebuild round trips from fills: per instrument, from flat to long or short and back to flat. Fills that add to
 * the position are entries, the others exits; a fill that flips the position closes the trip and opens the next one
 * with the rest. Partial fills of one order simply add up. A trip's P&L does not depend on how lots are matched:
 * for one flat-to-flat trip, FIFO and average cost give the same total.
 *
 * Instruments are kept apart: BTC bought with USDT and sold for USDC makes two unrelated positions (an open
 * long on BTC/USDT, an unmatched sell on BTC/USDC); merge or rename the fills first if that is what happened.
 */
export function roundTrips(fills: Iterable<Fill>, options: RoundTripOptions = {}): RoundTripResult {
  const feeValue = options.feeValue ?? defaultFeeValue;
  const allowShort = options.allowShort;
  const ledgers = new Map<string, Ledger>();
  const trips: RoundTrip[] = [];
  const unmatched: TripFill[] = [];
  for (const fill of sortFills(fills)) {
    if (!(fill.size > 0) || !(fill.price > 0)) continue;
    const key = `${fill.provider}\u0000${fill.instrument.symbol}`;
    let ledger = ledgers.get(key);
    if (!ledger) {
      const shorts = typeof allowShort === 'function' ? allowShort(fill.instrument) : (allowShort ?? fill.instrument.assetClass !== 'crypto');
      ledger = { book: undefined, rank: 0, shorts };
      ledgers.set(key, ledger);
    }
    trips.push(...apply(ledger, netOfBaseFee(fill), feeValue, unmatched));
  }
  const open: OpenPosition[] = [];
  for (const { book } of ledgers.values()) {
    if (!book) continue;
    const first = book.entries[0]!;
    open.push({
      provider: first.provider,
      instrument: first.instrument,
      side: book.side,
      since: first.time,
      size: book.size,
      entryPrice: avgPrice(book.entries),
      entries: book.entries,
      exits: book.exits,
    });
  }
  trips.sort((a, b) => a.exitTime - b.exitTime);
  return { trips, open, unmatched };
}
