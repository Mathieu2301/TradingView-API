import { InvalidArgumentError } from '../core/errors.js';
import type { CandleQuery } from '../core/provider.js';
import type { Candle } from '../core/types.js';
import { toMs } from '../core/util.js';

export const DEFAULT_LIMIT = 500;
export const MAX_CANDLES = 50_000;

export interface PageFetcher {
  /** Largest page the provider returns. */
  pageSize: number;
  /** Candles with `from <= time <= to`, ascending, at most `n`, starting at `from`. */
  forward(from: number, to: number, n: number, signal?: AbortSignal): Promise<Candle[]>;
  /** The latest candles with `time <= to`, ascending, at most `n`. */
  backward(to: number, n: number, signal?: AbortSignal): Promise<Candle[]>;
  /**
   * `true` when a page shorter than requested proves there is nothing more in that direction
   * (count-based APIs). Window-based APIs (Coinbase) leave it unset.
   */
  shortPageIsLast?: { forward: boolean; backward: boolean };
}

export interface ResolvedQuery {
  from?: number;
  to: number;
  limit: number;
}

export function resolveQuery(query: CandleQuery, now: number): ResolvedQuery {
  const to = query.to === undefined ? now : toMs(query.to, 'to');
  const from = query.from === undefined ? undefined : toMs(query.from, 'from');
  if (from !== undefined && from > to) throw new InvalidArgumentError('`from` must be before `to`');
  if (query.limit !== undefined && !(Number.isInteger(query.limit) && query.limit > 0)) {
    throw new InvalidArgumentError('`limit` must be a positive integer');
  }
  const limit = Math.min(query.limit ?? (from === undefined ? DEFAULT_LIMIT : MAX_CANDLES), MAX_CANDLES);
  return from === undefined ? { to, limit } : { from, to, limit };
}

/** Walk pages until the range or the limit is covered. Returns ascending, de-duplicated candles. */
export async function collectCandles(fetcher: PageFetcher, q: ResolvedQuery, signal?: AbortSignal): Promise<Candle[]> {
  const out: Candle[] = [];
  if (q.from !== undefined) {
    let cursor = q.from;
    while (out.length < q.limit) {
      signal?.throwIfAborted();
      const n = Math.min(fetcher.pageSize, q.limit - out.length);
      const page = (await fetcher.forward(cursor, q.to, n, signal)).filter((c) => c.time >= cursor && c.time <= q.to);
      if (page.length === 0) break;
      out.push(...page);
      const last = page[page.length - 1]!.time;
      if (last >= q.to || (fetcher.shortPageIsLast?.forward && page.length < n)) break;
      cursor = last + 1;
    }
    return out.slice(0, q.limit);
  }

  const chunks: Candle[][] = [];
  let count = 0;
  let cursor = q.to;
  while (count < q.limit) {
    signal?.throwIfAborted();
    const n = Math.min(fetcher.pageSize, q.limit - count);
    const page = (await fetcher.backward(cursor, n, signal)).filter((c) => c.time <= cursor);
    if (page.length === 0) break;
    chunks.unshift(page);
    count += page.length;
    cursor = page[0]!.time - 1;
    if (fetcher.shortPageIsLast?.backward && page.length < n) break;
  }
  const all = chunks.flat();
  return all.slice(Math.max(0, all.length - q.limit));
}

/** Sort ascending and drop duplicate open times (keeps the last one seen). */
export function normalizeCandles(candles: Candle[]): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const c of candles) byTime.set(c.time, c);
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}
