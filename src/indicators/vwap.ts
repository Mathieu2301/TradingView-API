import { checkNumber, runBatch, type Indicator } from './indicator.js';

export interface VWAPInput {
  /** Candle open time in ms (used for the daily anchor). */
  time: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface VWAPOptions {
  /** `day` restarts the average at each UTC day (default), `none` never restarts. */
  anchor?: 'day' | 'none';
}

/** Volume-weighted average price of the typical price (high + low + close) / 3. */
export class VWAP implements Indicator<VWAPInput, number> {
  readonly anchor: 'day' | 'none';
  private pv = 0;
  private vol = 0;
  private day: number | undefined;
  value: number | undefined;

  constructor(options: VWAPOptions = {}) {
    this.anchor = options.anchor ?? 'day';
  }

  next(bar: VWAPInput): number | undefined {
    for (const v of [bar.high, bar.low, bar.close, bar.volume]) checkNumber('VWAP', v);
    if (this.anchor === 'day') {
      const day = Math.floor(bar.time / 86_400_000);
      if (day !== this.day) {
        this.day = day;
        this.pv = 0;
        this.vol = 0;
      }
    }
    this.pv += ((bar.high + bar.low + bar.close) / 3) * bar.volume;
    this.vol += bar.volume;
    this.value = this.vol > 0 ? this.pv / this.vol : undefined;
    return this.value;
  }

  reset(): void {
    this.pv = 0;
    this.vol = 0;
    this.day = undefined;
    this.value = undefined;
  }
}

export function vwap(bars: Iterable<VWAPInput>, options: VWAPOptions = {}): (number | undefined)[] {
  return runBatch(new VWAP(options), bars);
}
