import { checkNumber, checkPeriod, runBatch, type Indicator } from './indicator.js';

export interface HLC {
  high: number;
  low: number;
  close: number;
}

/**
 * Average True Range with Wilder's smoothing (default period 14).
 * The first true range is high - low; the first ATR is the mean of the first `period` true ranges.
 */
export class ATR implements Indicator<HLC, number> {
  private prevClose: number | undefined;
  private count = 0;
  private sum = 0;
  value: number | undefined;

  constructor(readonly period = 14) {
    checkPeriod('ATR', period);
  }

  next(bar: HLC): number | undefined {
    checkNumber('ATR', bar.high);
    checkNumber('ATR', bar.low);
    checkNumber('ATR', bar.close);
    const tr =
      this.prevClose === undefined
        ? bar.high - bar.low
        : Math.max(bar.high - bar.low, Math.abs(bar.high - this.prevClose), Math.abs(bar.low - this.prevClose));
    this.prevClose = bar.close;
    this.count++;
    if (this.count < this.period) {
      this.sum += tr;
      return undefined;
    }
    this.value = this.count === this.period ? (this.sum + tr) / this.period : (this.value! * (this.period - 1) + tr) / this.period;
    return this.value;
  }

  reset(): void {
    this.prevClose = undefined;
    this.count = 0;
    this.sum = 0;
    this.value = undefined;
  }
}

export function atr(bars: Iterable<HLC>, period = 14): (number | undefined)[] {
  return runBatch(new ATR(period), bars);
}
