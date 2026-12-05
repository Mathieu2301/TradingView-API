import { systemClock } from '../core/clock.js';
import { instrument as toInstrument } from '../core/instrument.js';
import { ProviderError } from '../core/errors.js';
import type { Query } from '../core/http.js';
import type { Instrument } from '../core/types.js';
import { isoMs, isRecord, num } from '../core/util.js';
import type { Fill } from '../history/fill.js';
import { range, type ImportOptions } from '../history/import/common.js';
import { OandaClient, type OandaClientOptions } from './client.js';

const DAY = 86_400_000;
/** The transactions endpoint takes a range of at most a year. */
const WINDOW = 365 * DAY;

/** Windows meet at their edges: a fill exactly on one is listed twice. */
const seen = (list: Fill[], f: Fill) => list.length > 0 && list.slice(-50).some((g) => g.id === f.id);

/** OANDA name to a tickwire instrument: `EUR_USD` → `EUR/USD` (forex, native kept). */
export function oandaInstrumentOf(name: string): Instrument {
  const [base, quote] = name.toUpperCase().split('_') as [string, string | undefined];
  return toInstrument(quote ? `${base}/${quote}` : base, { assetClass: 'forex', native: name.toUpperCase() });
}

/**
 * An `ORDER_FILL` transaction to a fill: signed `units` give the side, `fullVWAP` (else `price`) the price, and
 * `commission` plus `guaranteedExecutionFee` the fee, in the account currency. Spread costs and financing are
 * not fees here (the spread is in the price).
 */
export function oandaFill(tx: unknown, accountCurrency: string | undefined, provider = 'oanda'): Fill | undefined {
  if (!isRecord(tx) || tx.type !== 'ORDER_FILL' || typeof tx.instrument !== 'string') return undefined;
  const units = num(tx.units, 'units', provider);
  if (units === 0) return undefined;
  const fee = Math.abs(Number(tx.commission ?? 0) || 0) + Math.abs(Number(tx.guaranteedExecutionFee ?? 0) || 0);
  return {
    provider,
    instrument: oandaInstrumentOf(tx.instrument),
    time: isoMs(tx.time, 'time', provider),
    side: units > 0 ? 'buy' : 'sell',
    price: num(tx.fullVWAP ?? tx.price, 'price', provider),
    size: Math.abs(units),
    fee,
    ...(accountCurrency ? { feeAsset: accountCurrency } : {}),
    id: String(tx.id),
    ...(tx.orderID !== undefined ? { orderId: String(tx.orderID) } : {}),
  };
}

export interface OandaFillsOptions extends ImportOptions, Omit<OandaClientOptions, keyof ImportOptions> {
  /** A client already set up (shared with a broker). */
  client?: OandaClient;
  /** Fill ids of the transactions endpoint per page (default and maximum 1 000). */
  pageSize?: number;
}

/**
 * The account's executions from `GET /v3/accounts/{id}/transactions?type=ORDER_FILL` and its pages, oldest
 * first, a year per request. `practice` reads the fxTrade Practice account (`OANDA_PRACTICE_TOKEN`), `live` the real one
 * (`OANDA_LIVE_TOKEN`). OANDA tokens cannot be made read-only: tickwire only reads here.
 */
export async function oandaFills(options: OandaFillsOptions = {}): Promise<Fill[]> {
  const http = options.client ?? new OandaClient(options.environment === 'live' ? 'oanda' : 'oanda-practice', options);
  const provider = http.environment === 'live' ? 'oanda' : 'oanda-practice';
  const signal = options.signal ? { signal: options.signal } : {};
  const { from, to } = range(options, (options.clock ?? systemClock).now());
  const id = await http.accountId();
  const { currency, created } = await accountInfo(http, id, signal);
  // Without a start, everything since the account was opened. One request covers at most a year.
  const start = from > 0 ? from : (created ?? to - 5 * 365 * DAY);
  const pageSize = Math.min(Math.max(options.pageSize ?? 1000, 1), 1000);
  const out: Fill[] = [];
  for (let windowStart = start; windowStart < to; windowStart += WINDOW) {
    const query = { type: 'ORDER_FILL', pageSize, from: new Date(windowStart).toISOString(), to: new Date(Math.min(to, windowStart + WINDOW)).toISOString() };
    for (const url of await pageUrls(http, id, query, provider, signal)) {
      options.signal?.throwIfAborted();
      const fills = await pageFills(http, String(url), currency, provider, options.signal);
      out.push(...fills.filter((f) => f.time >= from && f.time <= to && !seen(out, f)));
      options.onPage?.({ fills: fills.length, total: out.length });
    }
  }
  return out.sort((a, b) => a.time - b.time);
}

async function accountInfo(http: OandaClient, id: string, signal: { signal?: AbortSignal }): Promise<{ currency: string | undefined; created: number | undefined }> {
  const summary = await http.call<unknown>('GET', `/v3/accounts/${id}/summary`, signal);
  const account = isRecord(summary) && isRecord(summary.account) ? summary.account : {};
  const created = typeof account.createdTime === 'string' ? Date.parse(account.createdTime) : NaN;
  return { currency: typeof account.currency === 'string' ? account.currency : undefined, created: Number.isFinite(created) ? created : undefined };
}

async function pageUrls(http: OandaClient, id: string, query: Query, provider: string, signal: { signal?: AbortSignal }): Promise<unknown[]> {
  const index = await http.call<unknown>('GET', `/v3/accounts/${id}/transactions`, { query, ...signal });
  if (!isRecord(index) || !Array.isArray(index.pages)) throw new ProviderError(`${provider}: unexpected transactions payload`, { provider });
  return index.pages;
}

async function pageFills(http: OandaClient, url: string, currency: string | undefined, provider: string, signal: AbortSignal | undefined): Promise<Fill[]> {
  const page = await http.page<unknown>(url, signal);
  if (!isRecord(page) || !Array.isArray(page.transactions)) throw new ProviderError(`${provider}: unexpected transactions page`, { provider });
  return page.transactions.map((t) => oandaFill(t, currency, provider)).filter((f): f is Fill => f !== undefined);
}
