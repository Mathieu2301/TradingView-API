import type { Timeframe } from '../core/timeframe.js';
import type { Candle } from '../core/types.js';
import { cleanCandles } from './check.js';

/** Identifies one cached series. */
export interface SeriesKey {
  provider: string;
  /** Canonical instrument symbol (`BTC/USD`, `AAPL`). */
  symbol: string;
  timeframe: Timeframe;
}

/** Closed candles of one series, and the time ranges already fetched (inclusive open times). */
export interface StoredSeries {
  candles: Candle[];
  covered: [number, number][];
}

/** Where closed candles are kept between runs. */
export interface CandleStore {
  read(key: SeriesKey): Promise<StoredSeries>;
  /** Add closed candles and mark `covered` as fetched. */
  append(key: SeriesKey, candles: readonly Candle[], covered: readonly [number, number][]): Promise<void>;
  /** Forget one series, or everything. */
  clear(key?: SeriesKey): Promise<void>;
}

/** Merge overlapping or touching ranges. */
export function mergeRanges(ranges: readonly (readonly [number, number])[]): [number, number][] {
  const sorted = ranges.map(([a, b]) => [a, b] as [number, number]).sort((x, y) => x[0] - y[0]);
  const out: [number, number][] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else out.push(r);
  }
  return out;
}

/** Parts of `[from, to]` not inside `covered` (merged). */
export function missingRanges(covered: readonly (readonly [number, number])[], from: number, to: number): [number, number][] {
  const out: [number, number][] = [];
  let cursor = from;
  for (const [a, b] of mergeRanges(covered)) {
    if (b < cursor) continue;
    if (a > to) break;
    if (a > cursor) out.push([cursor, Math.min(a - 1, to)]);
    cursor = Math.max(cursor, b + 1);
    if (cursor > to) break;
  }
  if (cursor <= to) out.push([cursor, to]);
  return out;
}

const keyString = (k: SeriesKey) => `${k.provider}\u0000${k.symbol}\u0000${k.timeframe}`;

/** In-memory store (tests, short scripts). */
export class MemoryStore implements CandleStore {
  private readonly data = new Map<string, StoredSeries>();

  read(key: SeriesKey): Promise<StoredSeries> {
    const s = this.data.get(keyString(key));
    return Promise.resolve({ candles: [...(s?.candles ?? [])], covered: [...(s?.covered ?? [])] });
  }

  append(key: SeriesKey, candles: readonly Candle[], covered: readonly [number, number][]): Promise<void> {
    const k = keyString(key);
    const s = this.data.get(k) ?? { candles: [], covered: [] };
    this.data.set(k, { candles: cleanCandles([...s.candles, ...candles]), covered: mergeRanges([...s.covered, ...covered]) });
    return Promise.resolve();
  }

  clear(key?: SeriesKey): Promise<void> {
    if (key) this.data.delete(keyString(key));
    else this.data.clear();
    return Promise.resolve();
  }
}

/** File name of a timeframe that stays distinct on case-insensitive file systems (`1M` → `1mo`). */
const tfFile = (tf: Timeframe) => tf.replace(/M$/, 'mo');

/**
 * Store on disk, one folder per provider and instrument:
 * `<dir>/<provider>/<symbol>/<timeframe>.jsonl` (one candle per line, append-only) and `<timeframe>.ranges.json`.
 * Files can be read by any tool that understands JSON Lines (DuckDB, Polars, jq).
 * Node, Bun and Deno only (uses `node:fs`).
 */
export class FileStore implements CandleStore {
  constructor(readonly dir: string) {}

  private async paths(key: SeriesKey) {
    const { join } = await import('node:path');
    const folder = join(this.dir, encodeURIComponent(key.provider), encodeURIComponent(key.symbol));
    const base = join(folder, tfFile(key.timeframe));
    return { folder, data: `${base}.jsonl`, ranges: `${base}.ranges.json` };
  }

  async read(key: SeriesKey): Promise<StoredSeries> {
    const fs = await import('node:fs/promises');
    const p = await this.paths(key);
    const text = await fs.readFile(p.data, 'utf8').catch(() => '');
    const raw: Candle[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const c = JSON.parse(line) as Candle;
        if (Number.isFinite(c.time)) raw.push({ ...c, closed: true });
      } catch {
        // a torn last line after a crash: skip it, the range will be fetched again
      }
    }
    const candles = cleanCandles(raw);
    let covered: [number, number][];
    try {
      covered = mergeRanges(JSON.parse(await fs.readFile(p.ranges, 'utf8')) as [number, number][]);
    } catch {
      covered = [];
    }
    if (candles.length < raw.length) await this.rewrite(p, candles);
    return { candles, covered };
  }

  private async rewrite(p: { data: string }, candles: readonly Candle[]) {
    const fs = await import('node:fs/promises');
    const tmp = `${p.data}.${process.pid}.tmp`;
    await fs.writeFile(tmp, candles.map((c) => JSON.stringify(c)).join('\n') + (candles.length ? '\n' : ''));
    await fs.rename(tmp, p.data);
  }

  async append(key: SeriesKey, candles: readonly Candle[], covered: readonly [number, number][]): Promise<void> {
    const fs = await import('node:fs/promises');
    const p = await this.paths(key);
    await fs.mkdir(p.folder, { recursive: true });
    const closed = candles.filter((c) => c.closed);
    if (closed.length) await fs.appendFile(p.data, closed.map((c) => JSON.stringify(c)).join('\n') + '\n');
    if (covered.length) {
      let previous: [number, number][];
      try {
        previous = JSON.parse(await fs.readFile(p.ranges, 'utf8')) as [number, number][];
      } catch {
        previous = [];
      }
      const tmp = `${p.ranges}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(mergeRanges([...previous, ...covered])));
      await fs.rename(tmp, p.ranges);
    }
  }

  async clear(key?: SeriesKey): Promise<void> {
    const fs = await import('node:fs/promises');
    if (!key) {
      await fs.rm(this.dir, { recursive: true, force: true });
      return;
    }
    const p = await this.paths(key);
    await Promise.all([fs.rm(p.data, { force: true }), fs.rm(p.ranges, { force: true })]);
  }
}

/** Default cache folder: `$TICKWIRE_CACHE`, else `$XDG_CACHE_HOME/tickwire`, else `~/.cache/tickwire`. */
export async function defaultCacheDir(): Promise<string> {
  const { homedir } = await import('node:os');
  const { join } = await import('node:path');
  const env = process.env;
  if (env.TICKWIRE_CACHE) return env.TICKWIRE_CACHE;
  return join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'tickwire');
}
