import { systemClock } from '../../core/clock.js';
import { ProviderError } from '../../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../../core/instrument.js';
import { isRecord, num } from '../../core/util.js';
import type { Fill } from '../fill.js';
import { hmac, toHex } from '../sign.js';
import type { RateLimitOptions } from '../../core/rate-limiter.js';
import { client, credential, range, type ImportOptions } from './common.js';

const ID = 'binance';
const PAGE = 1000;
/** Documented request weight of GET /api/v3/myTrades without orderId. */
const WEIGHT = 20;

export interface BinanceFillsOptions extends ImportOptions {
  /** Pairs to import (`BTC/USDT`…): Binance only returns trades one symbol at a time. */
  instruments: InstrumentLike[];
  /** Default: `BINANCE_API_KEY`. A read-only key is enough. */
  apiKey?: string;
  /** Default: `BINANCE_API_SECRET` (HMAC key). */
  apiSecret?: string;
  /** Default 5000 ms. */
  recvWindow?: number;
}

/** HMAC-SHA256 signature of a Binance query string, hex encoded. */
export async function binanceSignature(secret: string, query: string): Promise<string> {
  return toHex(await hmac('SHA-256', secret, query));
}

const stringify = (q: Record<string, string | number>) => Object.fromEntries(Object.entries(q).map(([k, v]) => [k, String(v)]));

function toFill(row: unknown, inst: ReturnType<typeof toInstrument>): Fill {
  if (!isRecord(row)) throw new ProviderError('binance: unexpected myTrades row', { provider: ID });
  return {
    provider: ID,
    instrument: inst,
    time: num(row.time, 'time', ID),
    side: row.isBuyer === true ? 'buy' : 'sell',
    price: num(row.price, 'price', ID),
    size: num(row.qty, 'qty', ID),
    fee: num(row.commission, 'commission', ID),
    ...(typeof row.commissionAsset === 'string' ? { feeAsset: row.commissionAsset } : {}),
    id: String(row.id),
    orderId: String(row.orderId),
    liquidity: row.isMaker === true ? 'maker' : 'taker',
  };
}

/** Keys, HTTP client and signed GET shared by the Binance importers (spot trades, Convert). */
export function binanceSession(options: ImportOptions & { apiKey?: string; apiSecret?: string; recvWindow?: number }, rateLimit: RateLimitOptions = { capacity: 200, refillPerSecond: 40 }) {
  const apiKey = credential(ID, options.apiKey, 'BINANCE_API_KEY', 'apiKey');
  const secret = credential(ID, options.apiSecret, 'BINANCE_API_SECRET', 'apiSecret');
  const clock = options.clock ?? systemClock;
  const http = client(ID, 'https://api.binance.com', options, rateLimit, (_s, body) => isRecord(body) && [-2014, -2015, -1022].includes(Number(body.code)));
  const get = async (path: string, query: Record<string, string | number>, weight: number): Promise<unknown> => {
    options.signal?.throwIfAborted();
    const params = { ...query, recvWindow: options.recvWindow ?? 5000 };
    const { data } = await http.send<unknown>(path, {
      weight,
      headers: { 'X-MBX-APIKEY': apiKey },
      ...(options.signal ? { signal: options.signal } : {}),
      sign: async (req) => {
        const total = new URLSearchParams({ ...stringify(params), timestamp: String(clock.now()) }).toString();
        return { ...req, url: `${req.url.split('?')[0]}?${total}&signature=${await binanceSignature(secret, total)}` };
      },
    });
    return data;
  };
  return { clock, get };
}

/**
 * The account's spot trades from Binance `GET /api/v3/myTrades` (SIGNED, HMAC-SHA256), paged by trade id
 * from the first trade, one symbol at a time. Conversions made with Binance Convert are not spot trades:
 * import them with `binanceConvertFills`.
 */
export async function binanceFills(options: BinanceFillsOptions): Promise<Fill[]> {
  const { clock, get } = binanceSession(options);
  const { from, to } = range(options, clock.now());
  const out: Fill[] = [];
  for (const input of options.instruments) {
    const inst = toInstrument(input);
    const symbol = inst.native ?? `${inst.base}${inst.quote}`;
    let fromId = 0;
    while (true) {
      const data = await get('/api/v3/myTrades', { symbol, fromId, limit: PAGE }, WEIGHT);
      if (!Array.isArray(data)) throw new ProviderError('binance: unexpected myTrades payload', { provider: ID });
      const page = data.map((r) => toFill(r, inst));
      out.push(...page.filter((f) => f.time >= from && f.time <= to));
      options.onPage?.({ fills: page.length, total: out.length });
      const last = page.at(-1);
      if (page.length < PAGE || !last || last.time > to) break;
      fromId = Number(last.id) + 1;
    }
  }
  return out.sort((a, b) => a.time - b.time);
}
