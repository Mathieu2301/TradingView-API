import { NotSupportedError, ProviderError } from '../core/errors.js';
import type { InstrumentLike } from '../core/instrument.js';
import type { CandleQuery, Provider, ProviderCapabilities, RequestOptions } from '../core/provider.js';
import type { StreamOptions, TickStream } from '../core/stream.js';
import { parseTimeframe, type Timeframe } from '../core/timeframe.js';
import type { Candle, Instrument, Quote, Trade } from '../core/types.js';
import { isRecord } from '../core/util.js';
import { defineProvider, type SourceCandle, type SourceCandleQuery } from '../connect/define.js';
import { IbkrGateway, type IbkrGatewayOptions } from './gateway.js';

const ID = 'ibkr';
const DAY = 86_400_000;

/** IBKR bar size and the period one request covers (at most 1 000 bars, within the documented period/bar table). */
const BARS: Record<string, { bar: string; period: string; periodMs: number }> = {
  '1m': { bar: '1min', period: '16h', periodMs: 16 * 3_600_000 },
  '2m': { bar: '2min', period: '1d', periodMs: DAY },
  '3m': { bar: '3min', period: '2d', periodMs: 2 * DAY },
  '5m': { bar: '5min', period: '3d', periodMs: 3 * DAY },
  '10m': { bar: '10min', period: '6d', periodMs: 6 * DAY },
  '15m': { bar: '15min', period: '1w', periodMs: 7 * DAY },
  '30m': { bar: '30min', period: '1w', periodMs: 7 * DAY },
  '1h': { bar: '1h', period: '1m', periodMs: 30 * DAY },
  '2h': { bar: '2h', period: '3m', periodMs: 90 * DAY },
  '3h': { bar: '3h', period: '3m', periodMs: 90 * DAY },
  '4h': { bar: '4h', period: '3m', periodMs: 90 * DAY },
  '8h': { bar: '8h', period: '1y', periodMs: 365 * DAY },
  '1d': { bar: '1d', period: '2y', periodMs: 730 * DAY },
  '1w': { bar: '1w', period: '15y', periodMs: 15 * 365 * DAY },
  '1M': { bar: '1m', period: '15y', periodMs: 15 * 365 * DAY },
};

export const IBKR_TIMEFRAMES = Object.keys(BARS) as Timeframe[];

/** IBKR history bar size for a tickwire timeframe (`5m` → `5min`, `1M` → `1m`), or undefined. */
export function ibkrBar(timeframe: string): string | undefined {
  return BARS[timeframe]?.bar;
}

/** `startTime` format of the history endpoint: UTC `YYYYMMDD-hh:mm:ss`. */
export function ibkrTime(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 19)}`;
}

/** A snapshot value: `"168.42"`, `"C168.42"` (previous close), `"H…"` (halted), `"1,300"`, `"1.2K"`. */
export function snapshotNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const m = /^[CH]?(-?[\d,]*\.?\d+)([KMB])?$/i.exec(value.trim());
  if (!m) return undefined;
  const n = Number(m[1]!.replace(/,/g, ''));
  const scale = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] ?? '').toUpperCase() as 'K' | 'M' | 'B'] ?? 1;
  return Number.isFinite(n) ? n * scale : undefined;
}

/** A history bar. `t` is the bar's open time in ms (seconds are accepted too). */
export function ibkrCandle(bar: unknown): SourceCandle | undefined {
  if (!isRecord(bar)) return undefined;
  const t = Number(bar.t);
  const fields = [bar.o, bar.h, bar.l, bar.c].map(Number);
  if (!Number.isFinite(t) || !fields.every(Number.isFinite)) return undefined;
  const [open, high, low, close] = fields as [number, number, number, number];
  const v = Number(bar.v);
  return { time: t < 1e11 ? t * 1000 : t, open, high, low, close, volume: Number.isFinite(v) ? v : 0 };
}

export interface IbkrProviderOptions extends IbkrGatewayOptions {
  /** A gateway shared with an `IbkrPaperBroker` (one session per username). */
  gateway?: IbkrGateway;
  /** Include bars outside regular trading hours (default true: futures trade nearly around the clock). */
  outsideRth?: boolean;
  /** Poll interval of live candles (default a sixth of the timeframe, between 15 s and 60 s: history allows 50 calls a minute). */
  pollMs?: number;
}

/** Market data availability from field 6509 / `mdAvailability`: R realtime, D delayed, Z frozen, Y frozen delayed, N not subscribed. */
export type IbkrDataAvailability = 'realtime' | 'delayed' | 'frozen' | 'frozen_delayed' | 'not_subscribed' | 'unknown';

export function ibkrAvailability(code: unknown): IbkrDataAvailability {
  const c = typeof code === 'string' ? code[0] : undefined;
  return ({ R: 'realtime', D: 'delayed', Z: 'frozen', Y: 'frozen_delayed', N: 'not_subscribed' } as const)[c as 'R'] ?? 'unknown';
}

/** Quote plus IBKR's data availability flag. */
export interface IbkrQuote extends Quote {
  availability: IbkrDataAvailability;
}

/**
 * Interactive Brokers market data through the user's own Client Portal Gateway (`https://localhost:5000`):
 * stocks by ticker (`AAPL`), futures by root and expiry month (`ES@2026-12`, or `ES` for the nearest), anything
 * else by conid (`native`). Needs the gateway running and logged in, and IBKR market data subscriptions for real
 * time (without them IBKR sends delayed data where it offers it). Live candles are polled from the history API.
 */
export class IbkrProvider implements Provider {
  readonly id = ID;
  readonly capabilities: ProviderCapabilities;
  readonly gateway: IbkrGateway;
  private readonly inner: Provider;
  private readonly outsideRth: boolean;

  constructor(options: IbkrProviderOptions = {}) {
    this.gateway = options.gateway ?? new IbkrGateway(options);
    this.outsideRth = options.outsideRth ?? true;
    this.inner = defineProvider({
      id: ID,
      timeframes: IBKR_TIMEFRAMES,
      getCandles: (inst, tf, q) => this.candles(inst, tf, q),
      getQuote: (inst, o) => this.quote(inst, o),
      nativeSymbol: (inst) => inst.native ?? inst.symbol,
      pollMs: options.pollMs ?? ((tf) => Math.min(60_000, Math.max(15_000, Math.round(parseTimeframe(tf).ms / 6)))),
      ...(options.clock ? { clock: options.clock } : {}),
    });
    this.capabilities = this.inner.capabilities;
  }

  nativeSymbol(input: InstrumentLike): string {
    return this.inner.nativeSymbol(input);
  }

  getCandles(input: InstrumentLike, timeframe: Timeframe, query?: CandleQuery): Promise<Candle[]> {
    return this.inner.getCandles(input, timeframe, query);
  }

  getQuote(input: InstrumentLike, options?: RequestOptions): Promise<IbkrQuote> {
    return this.inner.getQuote(input, options) as Promise<IbkrQuote>;
  }

  streamTrades(_input: InstrumentLike, _options?: StreamOptions): TickStream<Trade> {
    throw new NotSupportedError('ibkr: live trades are not available through the Client Portal Gateway in tickwire (poll quotes or candles)', { provider: ID });
  }

  streamCandles(input: InstrumentLike, timeframe: Timeframe, options?: StreamOptions): TickStream<Candle> {
    return this.inner.streamCandles(input, timeframe, options);
  }

  private async history(conid: number, bar: string, period: string, startTime: number, direction: 1 | -1, signal?: AbortSignal): Promise<SourceCandle[]> {
    signal?.throwIfAborted();
    const body = await this.gateway.call<unknown>('GET', '/iserver/marketdata/history', {
      query: { conid, bar, period, startTime: ibkrTime(startTime), direction, outsideRth: this.outsideRth },
      slow: { key: 'history', everyMs: 1_250 },
    });
    if (!isRecord(body)) throw new ProviderError('ibkr: unexpected history payload', { provider: ID });
    return (Array.isArray(body.data) ? body.data : []).map(ibkrCandle).filter((c): c is SourceCandle => c !== undefined);
  }

  private async candles(inst: Instrument, timeframe: Timeframe, q: SourceCandleQuery): Promise<SourceCandle[]> {
    const spec = BARS[timeframe]!;
    const { conid } = await this.gateway.contract(inst);
    return q.from !== undefined ? this.forward(conid, spec, q.from, q) : this.backward(conid, spec, q);
  }

  private async forward(conid: number, spec: (typeof BARS)[string], from: number, q: SourceCandleQuery): Promise<SourceCandle[]> {
    const out: SourceCandle[] = [];
    for (let start = from; start <= q.to && out.length < q.limit; ) {
      const page = (await this.history(conid, spec.bar, spec.period, start, 1, q.signal)).filter((c) => c.time >= start && c.time <= q.to);
      out.push(...page);
      const last = page.at(-1)?.time;
      start = last !== undefined ? last + 1 : start + spec.periodMs;
    }
    return out;
  }

  private async backward(conid: number, spec: (typeof BARS)[string], q: SourceCandleQuery): Promise<SourceCandle[]> {
    const out: SourceCandle[] = [];
    let end = q.to;
    // Markets close: allow a few empty windows (weekends, holidays) before giving up.
    for (let empty = 0, calls = 0; out.length < q.limit && empty < 3 && calls < 100; calls++) {
      const page = (await this.history(conid, spec.bar, spec.period, end, -1, q.signal)).filter((c) => c.time <= end);
      if (page.length === 0) {
        empty++;
        end -= spec.periodMs;
        continue;
      }
      empty = 0;
      out.unshift(...page);
      end = Math.min(...page.map((c) => c.time)) - 1;
    }
    return out;
  }

  private async quote(inst: Instrument, options: RequestOptions): Promise<IbkrQuote> {
    const { conid } = await this.gateway.contract(inst);
    // The first snapshot of a conid only opens the feed ("pre-flight"): ask again until bid and ask arrive.
    let row: Record<string, unknown> = {};
    for (let i = 0; i < 5; i++) {
      options.signal?.throwIfAborted();
      const body = await this.gateway.call<unknown>('GET', '/iserver/marketdata/snapshot', { query: { conids: conid, fields: '31,84,85,86,88,6509' } });
      row = (Array.isArray(body) ? body.find((r) => isRecord(r) && Number(r.conid) === conid) : undefined) ?? {};
      if (row['84'] !== undefined && row['86'] !== undefined) break;
      if (i < 4) await this.gateway.sleep(500, options.signal);
    }
    return parseSnapshot(inst, row);
  }
}

/** Snapshot row to a quote; falls back to the last price when the book is empty (market closed, delayed data). */
export function parseSnapshot(inst: Instrument, row: Record<string, unknown>, now = Date.now()): IbkrQuote {
  const last = snapshotNumber(row['31']);
  const bid = snapshotNumber(row['84']) ?? last;
  const ask = snapshotNumber(row['86']) ?? last;
  const availability = ibkrAvailability(row['6509']);
  if (bid === undefined || ask === undefined) {
    const hint = availability === 'not_subscribed' ? ' (no market data subscription for it)' : '';
    throw new ProviderError(`ibkr: no quote for ${inst.symbol}${hint}`, { provider: ID });
  }
  const time = typeof row._updated === 'number' ? row._updated : now;
  return {
    instrument: inst,
    time,
    bid,
    ask,
    bidSize: snapshotNumber(row['88']) ?? 0,
    askSize: snapshotNumber(row['85']) ?? 0,
    ...(last !== undefined ? { last } : {}),
    availability,
  };
}
