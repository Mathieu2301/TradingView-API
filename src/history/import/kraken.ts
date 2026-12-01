import { systemClock } from '../../core/clock.js';
import { AuthenticationError, ProviderError, RateLimitError } from '../../core/errors.js';
import { isRecord, num } from '../../core/util.js';
import { parseVenueSymbol, type Fill } from '../fill.js';
import { concat, fromBase64, hmac, sha256, toBase64 } from '../sign.js';
import { client, credential, range, type ImportOptions } from './common.js';

const ID = 'kraken';
const PATH = '/0/private/TradesHistory';
/** Trades per page of TradesHistory (documented maximum). */
const PAGE = 100;

export interface KrakenFillsOptions extends ImportOptions {
  /** Default: `KRAKEN_API_KEY`. A key with "Query closed orders & trades" is enough. */
  apiKey?: string;
  /** Default: `KRAKEN_API_SECRET` (base64 private key). */
  apiSecret?: string;
}

/** Kraken REST signature: base64(HMAC-SHA512(base64-decoded secret, uri path + SHA256(nonce + POST data))). */
export async function krakenSignature(secret: string, path: string, nonce: string, postData: string): Promise<string> {
  const message = concat(new TextEncoder().encode(path) as Uint8Array<ArrayBuffer>, await sha256(nonce + postData));
  return toBase64(await hmac('SHA-512', fromBase64(secret), message));
}

function toFill(txid: string, row: unknown): Fill {
  if (!isRecord(row) || typeof row.pair !== 'string') throw new ProviderError('kraken: unexpected trade row', { provider: ID });
  const inst = parseVenueSymbol(row.pair, { assetClass: 'crypto', kraken: true });
  return {
    provider: ID,
    instrument: inst,
    time: Math.round(num(row.time, 'time', ID) * 1000),
    side: row.type === 'sell' ? 'sell' : 'buy',
    price: num(row.price, 'price', ID),
    size: num(row.vol, 'vol', ID),
    fee: num(row.fee ?? 0, 'fee', ID),
    // Kraken charges fees in the quote currency unless the order asked otherwise.
    feeAsset: inst.quote,
    id: txid,
    ...(typeof row.ordertxid === 'string' ? { orderId: row.ordertxid } : {}),
    ...(typeof row.maker === 'boolean' ? { liquidity: row.maker ? ('maker' as const) : ('taker' as const) } : {}),
  };
}

function result(body: unknown): Record<string, unknown> {
  const errors = isRecord(body) && Array.isArray(body.error) ? body.error.map(String) : [];
  const message = errors.join('; ');
  if (/EAPI:Invalid key|EAPI:Invalid signature|EGeneral:Permission denied|EAPI:Invalid nonce/.test(message)) {
    throw new AuthenticationError(`kraken: ${message}`, { provider: ID });
  }
  if (/rate limit/i.test(message)) throw new RateLimitError(`kraken: ${message}`, { provider: ID });
  if (message) throw new ProviderError(`kraken: ${message}`, { provider: ID });
  if (!isRecord(body) || !isRecord(body.result)) throw new ProviderError('kraken: unexpected payload', { provider: ID });
  return body.result;
}

function pageParams(from: number, to: number, cursor: string | undefined): Record<string, string> {
  return {
    // `start` is exclusive, `end` inclusive, both in seconds.
    ...(from > 0 ? { start: String(Math.floor(from / 1000) - 1) } : {}),
    end: String(Math.ceil(to / 1000)),
    limit: String(PAGE),
    with_cursor: 'true',
    ...(cursor ? { cursor } : {}),
  };
}

function nextCursor(r: Record<string, unknown>): string | undefined {
  return isRecord(r.cursor) && typeof r.cursor.next === 'string' && r.cursor.next !== '' ? r.cursor.next : undefined;
}

/**
 * The account's trades from Kraken `POST /0/private/TradesHistory` (API-Key / API-Sign, HMAC-SHA512 with a nonce),
 * newest first, 100 per page with the documented cursor pagination (`with_cursor` / `cursor.next`).
 */
export async function krakenFills(options: KrakenFillsOptions = {}): Promise<Fill[]> {
  const apiKey = credential(ID, options.apiKey, 'KRAKEN_API_KEY', 'apiKey');
  const secret = credential(ID, options.apiSecret, 'KRAKEN_API_SECRET', 'apiSecret');
  const clock = options.clock ?? systemClock;
  // Private calls cost 2 points of a counter that decays by 0.33 per second on the lowest tier (max 15).
  const http = client(ID, 'https://api.kraken.com', options, { capacity: 12, refillPerSecond: 0.33 });
  const { from, to } = range(options, clock.now());
  let lastNonce = 0;
  const out: Fill[] = [];
  let cursor: string | undefined;
  while (true) {
    options.signal?.throwIfAborted();
    const params = pageParams(from, to, cursor);
    const { data } = await http.send<unknown>(PATH, {
      method: 'POST',
      weight: 2,
      ...(options.signal ? { signal: options.signal } : {}),
      sign: async (req) => {
        lastNonce = Math.max(lastNonce + 1, clock.now() * 1000);
        const nonce = String(lastNonce);
        const body = new URLSearchParams({ nonce, ...params }).toString();
        return {
          ...req,
          body,
          headers: { ...req.headers, 'Content-Type': 'application/x-www-form-urlencoded', 'API-Key': apiKey, 'API-Sign': await krakenSignature(secret, PATH, nonce, body) },
        };
      },
    });
    const r = result(data);
    const trades = isRecord(r.trades) ? Object.entries(r.trades) : [];
    const page = trades.map(([txid, row]) => toFill(txid, row));
    out.push(...page.filter((f) => f.time >= from && f.time <= to));
    options.onPage?.({ fills: page.length, total: out.length });
    const next = nextCursor(r);
    if (!next || next === cursor || page.length === 0) break;
    cursor = next;
  }
  return out.sort((a, b) => a.time - b.time);
}
