import { InvalidArgumentError } from '../core/errors.js';
import { checkNumber, checkPeriod, runBatch, type Indicator } from './indicator.js';

export interface BollingerValue {
  middle: number;
  upper: number;
  lower: number;
}

export interface BollingerOptions {
  period?: number;
  /** Width of the bands in standard deviations (default 2). */
  stdDev?: number;
}

/** Bollinger Bands: SMA ± k × population standard deviation over `period` values (defaults 20, 2). */
export class BollingerBands implements Indicator<number, BollingerValue> {
  readonly period: number;
  readonly stdDev: number;
  private readonly window: number[] = [];
  value: BollingerValue | undefined;

  constructor(options: BollingerOptions = {}) {
    this.period = options.period ?? 20;
    this.stdDev = options.stdDev ?? 2;
    checkPeriod('BollingerBands', this.period);
    if (!(this.stdDev >= 0)) throw new InvalidArgumentError('BollingerBands: stdDev must be >= 0');
  }

  next(x: number): BollingerValue | undefined {
    checkNumber('BollingerBands', x);
    this.window.push(x);
    if (this.window.length > this.period) this.window.shift();
    if (this.window.length < this.period) return undefined;
    // Two passes over the window: exact and stable, O(period) per update.
    let sum = 0;
    for (const v of this.window) sum += v;
    const mean = sum / this.period;
    let sq = 0;
    for (const v of this.window) sq += (v - mean) ** 2;
    const sd = Math.sqrt(sq / this.period);
    this.value = { middle: mean, upper: mean + this.stdDev * sd, lower: mean - this.stdDev * sd };
    return this.value;
  }

  reset(): void {
    this.window.length = 0;
    this.value = undefined;
  }
}

export function bollinger(values: Iterable<number>, options: BollingerOptions = {}): (BollingerValue | undefined)[] {
  return runBatch(new BollingerBands(options), values);
}
