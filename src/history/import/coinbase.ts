import { systemClock } from '../../core/clock.js';
import { ProviderError } from '../../core/errors.js';
import type { PreparedRequest } from '../../core/http.js';
import { instrument as toInstrument, type InstrumentLike } from '../../core/instrument.js';
import { isoMs, isRecord, num } from '../../core/util.js';
import { parseVenueSymbol, type Fill } from '../fill.js';
import { fromBase64, hmac, toBase64 } from '../sign.js';
import { client, credential, range, type ImportOptions } from './common.js';

const ID = 'coinbase';
const PAGE = 100;

export interface CoinbaseFillsOptions extends ImportOptions {
  /** Products to import (`BTC/USD`…): the fills endpoint needs a product id. */
  instruments: InstrumentLike[];
  /** Default: `COINBASE_API_KEY`. A key with the "view" permission is enough. */
  apiKey?: string;
  /** Default: `COINBASE_API_SECRET` (base64, as shown when the key was created). */
  apiSecret?: string;
  /** Default: `COINBASE_API_PASSPHRASE`. */
  passphrase?: string;
}

/** Coinbase Exchange request signature: base64(HMAC-SHA256(base64-decoded secret, timestamp + method + path + body)). */
export async function coinbaseSignature(secret: string, timestamp: string, method: string, requestPath: string, body = ''): Promise<string> {
  return toBase64(await hmac('SHA-256', fromBase64(secret), `${timestamp}${method.toUpperCase()}${requestPath}${body}`));
}

function toFill(row: unknown): Fill {
  if (!isRecord(row) || typeof row.product_id !== 'string') throw new ProviderError('coinbase: unexpected fill row', { provider: ID });
  const inst = parseVenueSymbol(row.product_id, { assetClass: 'crypto' });
  return {
    provider: ID,
    instrument: inst,
    time: isoMs(row.created_at, 'created_at', ID),
    side: row.side === 'sell' ? 'sell' : 'buy',
    price: num(row.price, 'price', ID),
    size: num(row.size, 'size', ID),
    fee: num(row.fee ?? 0, 'fee', ID),
    feeAsset: inst.quote,
    id: String(row.trade_id),
    ...(row.order_id !== undefined ? { orderId: String(row.order_id) } : {}),
    ...(row.liquidity === 'M' ? { liquidity: 'maker' as const } : row.liquidity === 'T' ? { liquidity: 'taker' as const } : {}),
  };
}

/**
 * The account's fills from Coinbase Exchange `GET /fills` (CB-ACCESS-* headers, HMAC-SHA256), newest first,
 * paged with the `after` cursor until the start of the range.
 */
export async function coinbaseFills(options: CoinbaseFillsOptions): Promise<Fill[]> {
  const apiKey = credential(ID, options.apiKey, 'COINBASE_API_KEY', 'apiKey');
  const secret = credential(ID, options.apiSecret, 'COINBASE_API_SECRET', 'apiSecret');
  const passphrase = credential(ID, options.passphrase, 'COINBASE_API_PASSPHRASE', 'passphrase');
  const clock = options.clock ?? systemClock;
  const http = client(ID, 'https://api.exchange.coinbase.com', options, { capacity: 10, refillPerSecond: 8 });
  const { from, to } = range(options, clock.now());
  const sign = async (req: PreparedRequest): Promise<PreparedRequest> => {
    const url = new URL(req.url);
    const timestamp = String(Math.floor(clock.now() / 1000));
    const signature = await coinbaseSignature(secret, timestamp, 'GET', url.pathname + url.search);
    return {
      ...req,
      headers: { ...req.headers, 'CB-ACCESS-KEY': apiKey, 'CB-ACCESS-SIGN': signature, 'CB-ACCESS-TIMESTAMP': timestamp, 'CB-ACCESS-PASSPHRASE': passphrase },
    };
  };
  const out: Fill[] = [];
  for (const input of options.instruments) {
    const inst = toInstrument(input);
    const product = inst.native ?? `${inst.base}-${inst.quote}`;
    let after: string | undefined;
    while (true) {
      options.signal?.throwIfAborted();
      const { data, headers } = await http.send<unknown>('/fills', {
        query: { product_id: product, limit: PAGE, after },
        ...(options.signal ? { signal: options.signal } : {}),
        sign,
      });
      if (!Array.isArray(data)) throw new ProviderError('coinbase: unexpected fills payload', { provider: ID });
      const page = data.map(toFill);
      out.push(...page.filter((f) => f.time >= from && f.time <= to));
      options.onPage?.({ fills: page.length, total: out.length });
      after = headers.get('cb-after') ?? undefined;
      const oldest = page.at(-1);
      if (!after || page.length < PAGE || !oldest || oldest.time < from) break;
    }
  }
  return out.sort((a, b) => a.time - b.time);
}
