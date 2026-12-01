import { checkNumber, checkPeriod, runBatch, type Indicator } from './indicator.js';

/** Simple moving average of the last `period` values. */
export class SMA implements Indicator<number, number> {
  private readonly window: number[] = [];
  private head = 0;
  private sum = 0;
  private sinceResync = 0;
  value: number | undefined;

  constructor(readonly period: number) {
    checkPeriod('SMA', period);
  }

  next(x: number): number | undefined {
    checkNumber('SMA', x);
    if (this.window.length < this.period) {
      this.window.push(x);
      this.sum += x;
    } else {
      this.sum += x - this.window[this.head]!;
      this.window[this.head] = x;
      this.head = (this.head + 1) % this.period;
      // Re-add the window from scratch now and then so rounding errors never accumulate.
      if (++this.sinceResync >= this.period * 64) {
        this.sinceResync = 0;
        this.sum = this.window.reduce((a, b) => a + b, 0);
      }
    }
    this.value = this.window.length === this.period ? this.sum / this.period : undefined;
    return this.value;
  }

  reset(): void {
    this.window.length = 0;
    this.head = 0;
    this.sum = 0;
    this.sinceResync = 0;
    this.value = undefined;
  }
}

export function sma(values: Iterable<number>, period: number): (number | undefined)[] {
  return runBatch(new SMA(period), values);
}
