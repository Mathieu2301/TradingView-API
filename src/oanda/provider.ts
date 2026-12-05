import { NotSupportedError, ProviderError } from '../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { CandleQuery, Provider, ProviderCapabilities, RequestOptions } from '../core/provider.js';
import type { StreamOptions, TickStream } from '../core/stream.js';
import { parseTimeframe, type Timeframe } from '../core/timeframe.js';
import type { Candle, Instrument, Quote, Trade } from '../core/types.js';
import { isoMs, isRecord, num } from '../core/util.js';
import { defineProvider, type SourceCandle, type SourceCandleQuery } from '../connect/define.js';
import { OandaClient, oandaSymbol, type OandaClientOptions } from './client.js';

const ID = 'oanda';
/** Most candles one request returns. */
const PAGE = 5000;

/** tickwire timeframe → v20 granularity. */
const GRANULARITY: Record<string, string> = {
  '5s': 'S5',
  '10s': 'S10',
  '15s': 'S15',
  '30s': 'S30',
  '1m': 'M1',
  '2m': 'M2',
  '4m': 'M4',
  '5m': 'M5',
  '10m': 'M10',
  '15m': 'M15',
  '30m': 'M30',
  '1h': 'H1',
  '2h': 'H2',
  '3h': 'H3',
  '4h': 'H4',
  '6h': 'H6',
  '8h': 'H8',
  '12h': 'H12',
  '1d': 'D',
  '1w': 'W',
  '1M': 'M',
};

export const OANDA_TIMEFRAMES = Object.keys(GRANULARITY) as Timeframe[];

/** v20 granularity of a timeframe (`1h` → `H1`), or undefined. */
export function oandaGranularity(timeframe: string): string | undefined {
  return GRANULARITY[timeframe];
}

/** Which price the candles are built from: mid (default), bid or ask. */
export type OandaPriceComponent = 'mid' | 'bid' | 'ask';
const COMPONENT: Record<OandaPriceComponent, string> = { mid: 'M', bid: 'B', ask: 'A' };

/** A v20 candlestick (`{ time, volume, complete, mid: { o, h, l, c } }`). Volume is OANDA's tick count. */
export function oandaCandle(row: unknown, component: OandaPriceComponent = 'mid'): SourceCandle | undefined {
  if (!isRecord(row)) return undefined;
  const ohlc = row[component];
  if (!isRecord(ohlc)) return undefined;
  const time = typeof row.time === 'string' ? Date.parse(row.time) : NaN;
  const [open, high, low, close] = [ohlc.o, ohlc.h, ohlc.l, ohlc.c].map(Number) as [number, number, number, number];
  if (![time, open, high, low, close].every(Number.isFinite)) return undefined;
  const volume = Number(row.volume);
  return { time, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0, closed: row.complete === true };
}

/** One price of the pricing endpoint to a quote: best bid and ask, with their liquidity as sizes. */
export function oandaQuote(inst: Instrument, row: unknown): OandaQuote {
  if (!isRecord(row)) throw new ProviderError(`oanda: no price for ${inst.symbol}`, { provider: ID });
  const best = (side: unknown, closeout: unknown, field: string) => {
    const level = Array.isArray(side) && isRecord(side[0]) ? side[0] : undefined;
    const price = level ? num(level.price, field, ID) : num(closeout, field, ID);
    const size = level && level.liquidity !== undefined ? Number(level.liquidity) : 0;
    return { price, size: Number.isFinite(size) ? size : 0 };
  };
  const bid = best(row.bids, row.closeoutBid, 'bids');
  const ask = best(row.asks, row.closeoutAsk, 'asks');
  return {
    instrument: inst,
    time: isoMs(row.time, 'time', ID),
    bid: bid.price,
    ask: ask.price,
    bidSize: bid.size,
    askSize: ask.size,
    tradeable: row.tradeable !== false && row.status !== 'non-tradeable',
  };
}

/** Quote plus whether OANDA accepts orders on it right now (false on weekends and holidays). */
export interface OandaQuote extends Quote {
  tradeable: boolean;
}

/** A tradeable instrument of the account (`GET /v3/accounts/{id}/instruments`). */
export interface OandaInstrument {
  /** OANDA name: `EUR_USD`, `XAU_USD`, `SPX500_USD`. */
  name: string;
  /** tickwire instrument: `EUR/USD`, `XAU/USD` (forex), `SPX500/USD`. */
  instrument: Instrument;
  type: 'CURRENCY' | 'METAL' | 'CFD' | string;
  displayName: string;
  /** Price of one pip: 10^pipLocation (0.0001 on EUR/USD, 0.01 on USD/JPY). */
  pip: number;
  displayPrecision: number;
  /** Decimals allowed in an order's units (0: whole units). */
  tradeUnitsPrecision: number;
  minimumTradeSize: number;
  maximumOrderUnits: number;
  marginRate: number;
}

export function oandaInstrument(row: unknown): OandaInstrument {
  if (!isRecord(row) || typeof row.name !== 'string') throw new ProviderError('oanda: unexpected instrument payload', { provider: ID });
  const [base, quote] = row.name.split('_') as [string, string | undefined];
  const n = (v: unknown, field: string) => num(v, field, ID);
  return {
    name: row.name,
    instrument: toInstrument(quote ? `${base}/${quote}` : base, { assetClass: 'forex', native: row.name }),
    type: String(row.type ?? ''),
    displayName: String(row.displayName ?? row.name),
    pip: Number(`1e${n(row.pipLocation, 'pipLocation')}`),
    displayPrecision: n(row.displayPrecision, 'displayPrecision'),
    tradeUnitsPrecision: n(row.tradeUnitsPrecision ?? 0, 'tradeUnitsPrecision'),
    minimumTradeSize: n(row.minimumTradeSize ?? 1, 'minimumTradeSize'),
    maximumOrderUnits: n(row.maximumOrderUnits ?? 1e8, 'maximumOrderUnits'),
    marginRate: n(row.marginRate ?? 0, 'marginRate'),
  };
}

export interface OandaProviderOptions extends OandaClientOptions {
  /** A client shared with an OANDA broker. */
  client?: OandaClient;
  /** Candles from mid prices (default), bids or asks. */
  price?: OandaPriceComponent;
  /** Poll interval of live candles (default a sixth of the timeframe, between 2 s and 60 s). */
  pollMs?: number;
}

/**
 * OANDA v20 market data (forex, metals such as gold `XAU/USD`, and the CFDs the account offers), with the trader's own
 * personal access token. Pairs are written `EUR/USD` and become `EUR_USD`; any OANDA name can be passed as
 * `native`. Candles are aligned on UTC (days at 00:00, weeks on Monday) like every tickwire source; their
 * volume is OANDA's tick count. Live candles are polled.
 */
export class OandaProvider implements Provider {
  readonly id = ID;
  readonly capabilities: ProviderCapabilities;
  readonly client: OandaClient;
  private readonly inner: Provider;
  private readonly component: OandaPriceComponent;
  private readonly now: () => number;
  private instrumentList: Promise<OandaInstrument[]> | undefined;

  constructor(options: OandaProviderOptions = {}) {
    this.client = options.client ?? new OandaClient(ID, options);
    this.component = options.price ?? 'mid';
    const clock = options.clock;
    this.now = () => (clock ? clock.now() : Date.now());
    this.inner = defineProvider({
      id: ID,
      timeframes: OANDA_TIMEFRAMES,
      getCandles: (inst, tf, q) => this.candles(inst, tf, q),
      getQuote: (inst, o) => this.quote(inst, o),
      nativeSymbol: (inst) => oandaSymbol(inst),
      pollMs: options.pollMs ?? ((tf) => Math.min(60_000, Math.max(2_000, Math.round(parseTimeframe(tf).ms / 6)))),
      ...(options.clock ? { clock: options.clock } : {}),
    });
    this.capabilities = { ...this.inner.capabilities, trades: false };
  }

  nativeSymbol(input: InstrumentLike): string {
    return this.inner.nativeSymbol(input);
  }

  getCandles(input: InstrumentLike, timeframe: Timeframe, query?: CandleQuery): Promise<Candle[]> {
    return this.inner.getCandles(input, timeframe, query);
  }

  getQuote(input: InstrumentLike, options?: RequestOptions): Promise<OandaQuote> {
    return this.inner.getQuote(input, options) as Promise<OandaQuote>;
  }

  streamTrades(_input: InstrumentLike, _options?: StreamOptions): TickStream<Trade> {
    throw new NotSupportedError('oanda: OANDA publishes prices, not trades (poll quotes or stream candles)', { provider: ID });
  }

  streamCandles(input: InstrumentLike, timeframe: Timeframe, options?: StreamOptions): TickStream<Candle> {
    return this.inner.streamCandles(input, timeframe, options);
  }

  /** Instruments the account can trade, optionally of one type (`CURRENCY`, `METAL`, `CFD`). Cached per provider. */
  async instruments(type?: string): Promise<OandaInstrument[]> {
    this.instrumentList ??= (async () => {
      const id = await this.client.accountId();
      const body = await this.client.call<unknown>('GET', `/v3/accounts/${id}/instruments`);
      if (!isRecord(body) || !Array.isArray(body.instruments)) throw new ProviderError('oanda: unexpected instruments payload', { provider: ID });
      return body.instruments.map(oandaInstrument).sort((a, b) => a.name.localeCompare(b.name));
    })().catch((error: unknown) => {
      this.instrumentList = undefined;
      throw error;
    });
    const list = await this.instrumentList;
    return type ? list.filter((i) => i.type === type.toUpperCase()) : list;
  }

  /** One instrument's details, by tickwire symbol or OANDA name. */
  async instrumentInfo(input: InstrumentLike): Promise<OandaInstrument> {
    const name = typeof input === 'string' && /_/.test(input) ? input.toUpperCase() : oandaSymbol(toInstrument(input));
    const found = (await this.instruments()).find((i) => i.name === name);
    if (!found) throw new ProviderError(`oanda: ${name} is not tradeable on this account (tickwire oanda instruments lists them)`, { provider: ID });
    return found;
  }

  private async page(name: string, granularity: string, query: Record<string, string | number>, signal: AbortSignal | undefined): Promise<SourceCandle[]> {
    // The account-scoped path is the one OANDA documents today.
    const account = await this.client.accountId();
    const body = await this.client.call<unknown>('GET', `/v3/accounts/${account}/instruments/${encodeURIComponent(name)}/candles`, {
      query: { granularity, price: COMPONENT[this.component], alignmentTimezone: 'UTC', dailyAlignment: 0, weeklyAlignment: 'Monday', ...query },
      ...(signal ? { signal } : {}),
    });
    if (!isRecord(body) || !Array.isArray(body.candles)) throw new ProviderError('oanda: unexpected candles payload', { provider: ID });
    return body.candles.map((c) => oandaCandle(c, this.component)).filter((c): c is SourceCandle => c !== undefined);
  }

  private async candles(inst: Instrument, timeframe: Timeframe, q: SourceCandleQuery): Promise<SourceCandle[]> {
    const name = oandaSymbol(inst);
    const granularity = GRANULARITY[timeframe]!;
    const iso = (t: number) => new Date(t).toISOString();
    const out: SourceCandle[] = [];
    if (q.from !== undefined) {
      // Forward from `from`, PAGE candles at a time.
      for (let start = q.from; start <= q.to && out.length < q.limit; ) {
        q.signal?.throwIfAborted();
        const count = Math.min(PAGE, q.limit - out.length);
        const page = (await this.page(name, granularity, { from: iso(start), count }, q.signal)).filter((c) => c.time >= start && c.time <= q.to);
        out.push(...page);
        const last = page.at(-1)?.time;
        if (last === undefined || page.length < count) break;
        start = last + 1;
      }
      return out;
    }
    // Backward from `to`: `to` with a count returns the candles before it (OANDA refuses a `to` in the future).
    let end = q.to;
    while (out.length < q.limit) {
      q.signal?.throwIfAborted();
      const count = Math.min(PAGE, q.limit - out.length);
      const latest = end >= this.now();
      const page = (await this.page(name, granularity, latest ? { count } : { to: iso(end + 1), count }, q.signal)).filter((c) => c.time <= end);
      if (page.length === 0) break;
      out.unshift(...page);
      if (page.length < count) break;
      end = page[0]!.time - 1;
    }
    return out;
  }

  private async quote(inst: Instrument, options: RequestOptions): Promise<OandaQuote> {
    const name = oandaSymbol(inst);
    const id = await this.client.accountId();
    const body = await this.client.call<unknown>('GET', `/v3/accounts/${id}/pricing`, { query: { instruments: name }, ...(options.signal ? { signal: options.signal } : {}) });
    const row = isRecord(body) && Array.isArray(body.prices) ? body.prices.find((p) => isRecord(p) && p.instrument === name) : undefined;
    return oandaQuote(inst, row);
  }
}
