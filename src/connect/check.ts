import { NotSupportedError } from '../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { Provider } from '../core/provider.js';
import type { Timeframe } from '../core/timeframe.js';
import type { Candle } from '../core/types.js';
import { periodFloor } from '../series/time.js';

export interface ProviderCheck {
  name: string;
  ok: boolean;
  /** Not run (feature not offered, or not enough data). */
  skipped?: boolean;
  detail?: string;
}

export interface ProviderReport {
  provider: string;
  instrument: string;
  timeframe: Timeframe;
  /** `true` when no check failed. */
  ok: boolean;
  checks: ProviderCheck[];
}

export interface CheckProviderOptions {
  /** Default: `1h` when offered, otherwise the first candle timeframe. */
  timeframe?: Timeframe;
  /** Also wait for the first live candle (default false: it can take a poll interval or more). */
  stream?: boolean;
  /** Time allowed for the first live candle, in ms (default 30 000). */
  streamTimeoutMs?: number;
}

const pass = (name: string, detail?: string): ProviderCheck => ({ name, ok: true, ...(detail ? { detail } : {}) });
const fail = (name: string, detail: string): ProviderCheck => ({ name, ok: false, detail });
const skip = (name: string, detail: string): ProviderCheck => ({ name, ok: true, skipped: true, detail });
const iso = (t: number) => new Date(t).toISOString();

/** Problems in a candle list: order, alignment, OHLC consistency, `closed` flags. */
export function candleProblems(candles: readonly Candle[], timeframe: Timeframe): string[] {
  const problems: string[] = [];
  candles.forEach((c, i) => {
    const at = iso(c.time);
    if (i > 0 && c.time <= candles[i - 1]!.time) problems.push(`not strictly ascending at ${at}`);
    if (periodFloor(c.time, timeframe) !== c.time) problems.push(`${at} is not the start of a ${timeframe} period`);
    if (!(c.low <= Math.min(c.open, c.close) && c.high >= Math.max(c.open, c.close))) problems.push(`inconsistent OHLC at ${at}`);
    if (!(c.volume >= 0)) problems.push(`negative volume at ${at}`);
    if (!c.closed && i < candles.length - 1) problems.push(`forming candle ${at} is not the last one`);
  });
  return problems.slice(0, 5);
}

const same = (a: Candle, b: Candle) => a.open === b.open && a.high === b.high && a.low === b.low && a.close === b.close && a.volume === b.volume;

async function rangeChecks(p: Provider, inst: string, tf: Timeframe, latest: Candle[]): Promise<ProviderCheck[]> {
  const closed = latest.filter((c) => c.closed);
  if (closed.length < 20) return [skip('from / to / limit', `only ${closed.length} closed candles`)];
  const a = closed[closed.length - 20]!;
  const b = closed[closed.length - 10]!;
  const fromLimit = await p.getCandles(inst, tf, { from: a.time, limit: 5 });
  const toLimit = await p.getCandles(inst, tf, { to: b.time, limit: 5 });
  const range = await p.getCandles(inst, tf, { from: a.time, to: b.time });
  const expected = closed.filter((c) => c.time >= a.time && c.time <= b.time);
  const checks: ProviderCheck[] = [];
  checks.push(
    fromLimit.length === 5 && fromLimit[0]!.time === a.time
      ? pass('from + limit: the first candles from `from`')
      : fail('from + limit: the first candles from `from`', `got ${fromLimit.length} candles starting ${fromLimit[0] ? iso(fromLimit[0].time) : '-'}, expected 5 from ${iso(a.time)}`),
  );
  checks.push(
    toLimit.length === 5 && toLimit[toLimit.length - 1]!.time === b.time
      ? pass('to + limit: the last candles up to `to`')
      : fail('to + limit: the last candles up to `to`', `got ${toLimit.length} candles ending ${toLimit.length ? iso(toLimit[toLimit.length - 1]!.time) : '-'}, expected 5 up to ${iso(b.time)}`),
  );
  const sameRange = range.length === expected.length && range.every((c, i) => c.time === expected[i]!.time && same(c, expected[i]!));
  checks.push(
    sameRange
      ? pass('from + to: the same closed candles as the latest request')
      : fail('from + to: the same closed candles as the latest request', `got ${range.length} candles, expected ${expected.length} identical ones`),
  );
  return checks;
}

async function quoteCheck(p: Provider, inst: string): Promise<ProviderCheck> {
  const name = 'quote: bid <= ask';
  if (p.capabilities.quotes === false) return skip(name, 'quotes not offered');
  try {
    const q = await p.getQuote(inst);
    return q.bid > 0 && q.ask >= q.bid ? pass(name, `bid ${q.bid} ask ${q.ask}`) : fail(name, `bid ${q.bid} ask ${q.ask}`);
  } catch (error) {
    if (error instanceof NotSupportedError) return skip(name, error.message);
    return fail(name, (error as Error).message);
  }
}

async function unsupportedCheck(p: Provider, inst: string): Promise<ProviderCheck> {
  const name = 'unsupported timeframe is refused';
  const odd = (['7m', '13m', '7h', '3d'] as Timeframe[]).find((t) => !p.capabilities.candleTimeframes.includes(t));
  if (!odd) return skip(name, 'every probe timeframe is supported');
  try {
    await p.getCandles(inst, odd, { limit: 2 });
    return fail(name, `${odd} returned candles although it is not listed in capabilities`);
  } catch (error) {
    return error instanceof NotSupportedError ? pass(name) : fail(name, `threw ${(error as Error).name} instead of NotSupportedError`);
  }
}

async function streamCheck(p: Provider, inst: string, tf: Timeframe, timeoutMs: number): Promise<ProviderCheck> {
  const name = 'live candles: first update';
  if (!p.capabilities.streamTimeframes.includes(tf)) return skip(name, `${tf} not offered live`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for await (const c of p.streamCandles(inst, tf, { signal: controller.signal })) {
      return candleProblems([c], tf).length ? fail(name, candleProblems([c], tf)[0]!) : pass(name, `${iso(c.time)} close ${c.close}`);
    }
    return fail(name, `nothing within ${timeoutMs} ms`);
  } catch (error) {
    return fail(name, (error as Error).message);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/**
 * Check, against the live source, that a provider keeps the contract the rest of tickwire relies on: ascending,
 * aligned, consistent candles; `from`, `to` and `limit` honoured; stable history; quotes and timeframes as
 * declared. Run it on a custom source before trusting it.
 */
export async function checkProvider(provider: Provider, instrument: InstrumentLike, options: CheckProviderOptions = {}): Promise<ProviderReport> {
  const inst = toInstrument(instrument).symbol;
  const tfs = provider.capabilities.candleTimeframes;
  const tf = options.timeframe ?? (tfs.includes('1h') ? '1h' : tfs[0]!);
  const checks: ProviderCheck[] = [];
  const latest = await provider.getCandles(inst, tf, { limit: 50 });
  const problems = candleProblems(latest, tf);
  checks.push(latest.length === 0 ? fail('latest candles', 'no candles') : latest.length > 50 ? fail('latest candles', `${latest.length} candles for limit 50`) : pass('latest candles', `${latest.length} candles, last ${iso(latest[latest.length - 1]!.time)}`));
  checks.push(problems.length ? fail('candles are ascending, aligned and consistent', problems.join('; ')) : pass('candles are ascending, aligned and consistent'));
  checks.push(...(await rangeChecks(provider, inst, tf, latest)));
  checks.push(await unsupportedCheck(provider, inst));
  checks.push(await quoteCheck(provider, inst));
  if (options.stream) checks.push(await streamCheck(provider, inst, tf, options.streamTimeoutMs ?? 30_000));
  return { provider: provider.id, instrument: inst, timeframe: tf, ok: checks.every((c) => c.ok), checks };
}
