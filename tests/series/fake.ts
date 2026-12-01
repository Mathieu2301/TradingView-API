import type { Candle, CandleQuery, InstrumentLike, Provider, TickStream, Timeframe } from '../../src/index.js';
import { instrument, timeframeToMs } from '../../src/index.js';

export const H = 3_600_000;
export const T0 = Date.UTC(2026, 10, 1); // 2026-11-01 00:00 UTC

export function candle(time: number, close = 100, closed = true): Candle {
  return { time, open: close, high: close + 1, low: close - 1, close, volume: 1, closed };
}

/** Controllable live feed. */
export class FakeFeed implements TickStream<Candle> {
  private queue: Candle[] = [];
  private waiter: ((r: IteratorResult<Candle>) => void) | null = null;
  closed = false;
  push(c: Candle) {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ value: c, done: false });
    } else this.queue.push(c);
  }
  close() {
    this.closed = true;
    this.waiter?.({ value: undefined, done: true });
    this.waiter = null;
  }
  [Symbol.asyncIterator](): AsyncIterator<Candle> {
    return {
      next: () => {
        if (this.queue.length) return Promise.resolve({ value: this.queue.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((r) => (this.waiter = r));
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

/** Provider serving hourly candles from a list; records history requests. */
export class FakeProvider implements Provider {
  readonly id = 'fake';
  readonly capabilities = { candleTimeframes: ['1h'] as Timeframe[], streamTimeframes: ['1h'] as Timeframe[], candlesFromTrades: false };
  readonly requests: { from?: number; to?: number; limit?: number }[] = [];
  readonly feeds: FakeFeed[] = [];
  constructor(
    public data: Candle[],
    private readonly now: () => number,
  ) {}
  nativeSymbol(i: InstrumentLike) {
    return instrument(i).symbol;
  }
  async getCandles(_i: InstrumentLike, tf: Timeframe, q: CandleQuery = {}): Promise<Candle[]> {
    const from = q.from === undefined ? undefined : Number(q.from);
    const to = q.to === undefined ? this.now() : Number(q.to);
    this.requests.push({ ...(from !== undefined ? { from } : {}), to, ...(q.limit !== undefined ? { limit: q.limit } : {}) });
    const running = Math.floor(this.now() / timeframeToMs(tf)) * timeframeToMs(tf);
    let list = this.data
      .filter((c) => (from === undefined || c.time >= from) && c.time <= to)
      .map((c) => (c.time >= running ? { ...c, closed: false } : c));
    if (q.limit !== undefined) list = from === undefined ? list.slice(-q.limit) : list.slice(0, q.limit);
    return list;
  }
  async getQuote(): Promise<never> {
    throw new Error('not used');
  }
  streamTrades(): never {
    throw new Error('not used');
  }
  streamCandles(): TickStream<Candle> {
    const f = new FakeFeed();
    this.feeds.push(f);
    return f;
  }
}
