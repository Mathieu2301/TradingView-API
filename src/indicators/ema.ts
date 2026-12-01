import { checkNumber, checkPeriod, runBatch, type Indicator } from './indicator.js';

/**
 * Exponential moving average, smoothing 2 / (period + 1), seeded with the simple average
 * of the first `period` values (first value at index period - 1).
 */
export class EMA implements Indicator<number, number> {
  readonly alpha: number;
  private count = 0;
  private seedSum = 0;
  value: number | undefined;

  constructor(readonly period: number) {
    checkPeriod('EMA', period);
    this.alpha = 2 / (period + 1);
  }

  next(x: number): number | undefined {
    checkNumber('EMA', x);
    this.count++;
    if (this.count < this.period) {
      this.seedSum += x;
      return undefined;
    }
    if (this.count === this.period) {
      this.value = (this.seedSum + x) / this.period;
    } else {
      this.value = this.value! + this.alpha * (x - this.value!);
    }
    return this.value;
  }

  reset(): void {
    this.count = 0;
    this.seedSum = 0;
    this.value = undefined;
  }
}

export function ema(values: Iterable<number>, period: number): (number | undefined)[] {
  return runBatch(new EMA(period), values);
}
