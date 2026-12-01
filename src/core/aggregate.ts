import { InvalidArgumentError } from './errors.js';
import { parseTimeframe, type Timeframe } from './timeframe.js';
import type { Candle, Trade } from './types.js';

/** Open time of the period containing `time`, aligned on UTC (seconds to weeks; weeks start on Monday). */
export function periodStart(time: number, timeframe: Timeframe): number {
  const { unit, ms } = parseTimeframe(timeframe);
  if (unit === 'M') throw new InvalidArgumentError('Monthly periods cannot be built from trades');
  if (unit === 'w') {
    const monday = 4 * 86_400_000; // 1970-01-05 was a Monday
    return Math.floor((time - monday) / ms) * ms + monday;
  }
  return Math.floor(time / ms) * ms;
}

/**
 * Builds candles from a trade feed. `update(trade)` returns the candles to emit:
 * the previous candle with `closed: true` when a new period starts, then the running candle.
 * Periods without trades produce no candle.
 */
export class CandleBuilder {
  private current: { time: number; open: number; high: number; low: number; close: number; volume: number } | null = null;

  constructor(readonly timeframe: Timeframe) {
    periodStart(0, timeframe); // validates
  }

  update(trade: Pick<Trade, 'time' | 'price' | 'size'>): Candle[] {
    const time = periodStart(trade.time, this.timeframe);
    const out: Candle[] = [];
    const c = this.current;
    if (c && time < c.time) return out; // late trade from a period already closed
    if (c && time > c.time) {
      out.push({ ...c, closed: true });
      this.current = null;
    }
    if (!this.current) {
      this.current = { time, open: trade.price, high: trade.price, low: trade.price, close: trade.price, volume: 0 };
    }
    const cur = this.current;
    cur.high = Math.max(cur.high, trade.price);
    cur.low = Math.min(cur.low, trade.price);
    cur.close = trade.price;
    cur.volume += trade.size;
    out.push({ ...cur, closed: false });
    return out;
  }

  /** Close the running candle when its period is over at `now` (call it on a timer to close idle periods). */
  flush(now: number): Candle[] {
    const c = this.current;
    if (!c || periodStart(now, this.timeframe) <= c.time) return [];
    this.current = null;
    return [{ ...c, closed: true }];
  }
}

/** Batch version: candles from a list of trades in time order. The last candle is marked open. */
export function candlesFromTrades(trades: Iterable<Pick<Trade, 'time' | 'price' | 'size'>>, timeframe: Timeframe): Candle[] {
  const builder = new CandleBuilder(timeframe);
  const out = new Map<number, Candle>();
  for (const trade of trades) for (const c of builder.update(trade)) out.set(c.time, c);
  return [...out.values()];
}
