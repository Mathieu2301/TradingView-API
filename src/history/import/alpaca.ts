import { systemClock } from '../../core/clock.js';
import { ProviderError } from '../../core/errors.js';
import { isoMs, isRecord, num } from '../../core/util.js';
import { parseVenueSymbol, type Fill } from '../fill.js';
import { client, credential, range, type ImportOptions } from './common.js';

const ID = 'alpaca';
const PAGE = 100;

export interface AlpacaFillsOptions extends ImportOptions {
  /** Default: `APCA_API_KEY_ID`. */
  keyId?: string;
  /** Default: `APCA_API_SECRET_KEY`. */
  secretKey?: string;
  /** Paper trading account (https://paper-api.alpaca.markets). Default false. */
  paper?: boolean;
}

function toFill(row: unknown): Fill {
  if (!isRecord(row) || typeof row.symbol !== 'string') throw new ProviderError('alpaca: unexpected activity row', { provider: ID });
  const symbol = row.symbol;
  // Crypto is `BTC/USD` today; older activities use `BTCUSD`. Stock tickers have at most 5 letters before a class suffix.
  const crypto = symbol.includes('/') || /^[A-Z0-9]{2,}(USD|USDT|USDC|BTC)$/.test(symbol) && symbol.length >= 6 && !symbol.includes('.');
  const inst = parseVenueSymbol(symbol, { assetClass: crypto ? 'crypto' : 'stock' });
  return {
    provider: ID,
    instrument: inst,
    time: isoMs(row.transaction_time, 'transaction_time', ID),
    side: row.side === 'buy' ? 'buy' : 'sell',
    price: num(row.price, 'price', ID),
    size: Math.abs(num(row.qty, 'qty', ID)),
    // Fills carry no fee: Alpaca books fees as separate activities.
    fee: 0,
    feeAsset: inst.quote,
    id: String(row.id),
    ...(row.order_id !== undefined ? { orderId: String(row.order_id) } : {}),
  };
}

/**
 * The account's executions from Alpaca `GET /v2/account/activities/FILL` (APCA-API-* headers), oldest first,
 * 100 per page with `page_token`. `sell_short` becomes a `sell`: `roundTrips` sees the short.
 */
export async function alpacaFills(options: AlpacaFillsOptions = {}): Promise<Fill[]> {
  const keyId = credential(ID, options.keyId, 'APCA_API_KEY_ID', 'keyId');
  const secretKey = credential(ID, options.secretKey, 'APCA_API_SECRET_KEY', 'secretKey');
  const clock = options.clock ?? systemClock;
  const http = client(ID, options.paper ? 'https://paper-api.alpaca.markets' : 'https://api.alpaca.markets', options, { capacity: 10, refillPerSecond: 3 });
  const { from, to } = range(options, clock.now());
  const out: Fill[] = [];
  let token: string | undefined;
  while (true) {
    options.signal?.throwIfAborted();
    const { data } = await http.send<unknown>('/v2/account/activities/FILL', {
      query: {
        direction: 'asc',
        page_size: PAGE,
        ...(from > 0 ? { after: new Date(from).toISOString() } : {}),
        until: new Date(to).toISOString(),
        ...(token ? { page_token: token } : {}),
      },
      headers: { 'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secretKey },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!Array.isArray(data)) throw new ProviderError('alpaca: unexpected activities payload', { provider: ID });
    const page = data.filter((r) => !isRecord(r) || r.activity_type === undefined || r.activity_type === 'FILL').map(toFill);
    out.push(...page.filter((f) => f.time >= from && f.time <= to));
    options.onPage?.({ fills: page.length, total: out.length });
    if (data.length < PAGE) break;
    const last = data.at(-1);
    token = isRecord(last) ? String(last.id) : undefined;
    if (!token) break;
  }
  return out.sort((a, b) => a.time - b.time);
}
