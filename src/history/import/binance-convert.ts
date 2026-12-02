import { ProviderError } from '../../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../../core/instrument.js';
import type { Instrument } from '../../core/types.js';
import { isRecord, num } from '../../core/util.js';
import { resolveTime } from '../../series/time.js';
import { assetName, QUOTES, type Fill } from '../fill.js';
import { binanceSession } from './binance.js';
import type { ImportOptions } from './common.js';

const ID = 'binance-convert';
const PATH = '/sapi/v1/convert/tradeFlow';
/** Documented: at most 1 000 records per call. */
const PAGE = 1000;
/** Documented: at most 30 days between `startTime` and `endTime`. */
const WINDOW = 30 * 86_400_000;
/** Documented request weight (UID): 3 000, against a UID limit of 180 000 per minute. */
const WEIGHT = 3000;
/** Default start when `from` is not given: Binance Convert did not exist before. */
export const BINANCE_CONVERT_START = Date.UTC(2019, 0, 1);

export interface BinanceConvertFillsOptions extends ImportOptions {
  /**
   * Pairs to keep, each conversion oriented on the pair it matches (`BTC/USDT`: USDT → BTC is a buy, BTC → USDT
   * a sell). Default: every conversion, its quote picked from `quoteAssets`.
   */
  instruments?: InstrumentLike[];
  /**
   * Quote currencies by priority, used without `instruments`: the asset that comes first is the quote. When neither
   * asset is listed, the asset given away is the quote (a buy of the asset received). Default: USD stablecoins, fiat,
   * then BTC, ETH, BNB.
   */
  quoteAssets?: string[];
  /** Default: `BINANCE_API_KEY`. A read-only key is enough. */
  apiKey?: string;
  /** Default: `BINANCE_API_SECRET` (HMAC key). */
  apiSecret?: string;
  /** Default 5000 ms. */
  recvWindow?: number;
}

interface Conversion {
  id: string;
  orderId?: string;
  time: number;
  fromAsset: string;
  fromAmount: number;
  toAsset: string;
  toAmount: number;
}

function toConversion(row: unknown): Conversion | undefined {
  if (!isRecord(row)) throw new ProviderError('binance-convert: unexpected tradeFlow row', { provider: ID });
  if (row.orderStatus !== 'SUCCESS') return undefined;
  const orderId = row.orderId;
  return {
    id: String(row.quoteId ?? orderId),
    // Order ids are int64: past 2^53 a JSON number has already lost digits, so only keep exact ones.
    ...(typeof orderId === 'string' || Number.isSafeInteger(orderId) ? { orderId: String(orderId) } : {}),
    time: num(row.createTime, 'createTime', ID),
    fromAsset: assetName(String(row.fromAsset)),
    fromAmount: num(row.fromAmount, 'fromAmount', ID),
    toAsset: assetName(String(row.toAsset)),
    toAmount: num(row.toAmount, 'toAmount', ID),
  };
}

/** The pair a conversion trades, and whether it bought the base. */
function orient(c: Conversion, instruments: Instrument[] | undefined, quotes: string[]): { inst: Instrument; buy: boolean } | undefined {
  if (instruments) {
    const inst = instruments.find((i) => (i.base === c.toAsset && i.quote === c.fromAsset) || (i.base === c.fromAsset && i.quote === c.toAsset));
    return inst && { inst, buy: inst.base === c.toAsset };
  }
  const rank = (a: string) => (quotes.includes(a) ? quotes.indexOf(a) : Infinity);
  const buy = rank(c.fromAsset) <= rank(c.toAsset);
  const [base, quote] = buy ? [c.toAsset, c.fromAsset] : [c.fromAsset, c.toAsset];
  return { inst: toInstrument(`${base}/${quote}`, { assetClass: 'crypto' }), buy };
}

/** A conversion as a fill: size in base units, price in quote per base. Convert charges no separate fee. */
function convertFill(c: Conversion, inst: Instrument, buy: boolean): Fill {
  const size = buy ? c.toAmount : c.fromAmount;
  const quoteAmount = buy ? c.fromAmount : c.toAmount;
  return {
    provider: ID,
    instrument: inst,
    time: c.time,
    side: buy ? 'buy' : 'sell',
    price: size > 0 ? quoteAmount / size : 0,
    size,
    fee: 0,
    id: c.id,
    ...(c.orderId !== undefined ? { orderId: c.orderId } : {}),
  };
}

/** 30-day windows covering [from, to]. */
function convertWindows(from: number, to: number): [number, number][] {
  const out: [number, number][] = [];
  for (let start = from; start <= to; start += WINDOW) out.push([start, Math.min(start + WINDOW - 1, to)]);
  return out;
}

/**
 * The account's Binance Convert history from `GET /sapi/v1/convert/tradeFlow` (SIGNED, HMAC-SHA256), as fills:
 * completed conversions only (`orderStatus` SUCCESS), walked in 30-day windows from `from` (default 2019-01-01)
 * to `to`. A window that holds more than one page is split in two until each half fits.
 */
export async function binanceConvertFills(options: BinanceConvertFillsOptions = {}): Promise<Fill[]> {
  const { clock, get } = binanceSession(options, options.rateLimit ?? { capacity: 30_000, refillPerSecond: 2_000 });
  const now = clock.now();
  const from = options.from === undefined ? BINANCE_CONVERT_START : resolveTime(options.from, now);
  const to = options.to === undefined ? now : resolveTime(options.to, now);
  const instruments = options.instruments?.map((i) => toInstrument(i, { assetClass: 'crypto' }));
  const quotes = (options.quoteAssets ?? QUOTES).map((a) => assetName(a));
  const byId = new Map<string, Fill>();

  const walk = async (start: number, end: number): Promise<void> => {
    const data = await get(PATH, { startTime: start, endTime: end, limit: PAGE }, WEIGHT);
    if (!isRecord(data) || !Array.isArray(data.list)) throw new ProviderError('binance-convert: unexpected tradeFlow payload', { provider: ID });
    if ((data.moreData === true || data.list.length >= PAGE) && end - start > 1000) {
      const mid = start + Math.floor((end - start) / 2);
      await walk(start, mid);
      return walk(mid + 1, end);
    }
    let added = 0;
    for (const row of data.list) {
      const c = toConversion(row);
      const o = c && c.time >= from && c.time <= to ? orient(c, instruments, quotes) : undefined;
      if (c && o && !byId.has(c.id)) {
        byId.set(c.id, convertFill(c, o.inst, o.buy));
        added++;
      }
    }
    options.onPage?.({ fills: added, total: byId.size });
  };

  for (const [start, end] of convertWindows(from, to)) await walk(start, end);
  return [...byId.values()].sort((a, b) => a.time - b.time || (a.id ?? '').localeCompare(b.id ?? ''));
}
