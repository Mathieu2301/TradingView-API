import { checkNumber, checkPeriod, runBatch, type Indicator } from './indicator.js';

/**
 * Relative Strength Index with Wilder's smoothing. The first value needs `period + 1` inputs.
 * A flat series gives 50; a series with gains and no losses gives 100.
 */
export class RSI implements Indicator<number, number> {
  private prev: number | undefined;
  private count = 0;
  private avgGain = 0;
  private avgLoss = 0;
  value: number | undefined;

  constructor(readonly period = 14) {
    checkPeriod('RSI', period);
  }

  next(x: number): number | undefined {
    checkNumber('RSI', x);
    const prev = this.prev;
    this.prev = x;
    if (prev === undefined) return undefined;
    const change = x - prev;
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    this.count++;
    if (this.count <= this.period) {
      this.avgGain += gain / this.period;
      this.avgLoss += loss / this.period;
      if (this.count < this.period) return undefined;
    } else {
      this.avgGain = (this.avgGain * (this.period - 1) + gain) / this.period;
      this.avgLoss = (this.avgLoss * (this.period - 1) + loss) / this.period;
    }
    if (this.avgLoss === 0) this.value = this.avgGain === 0 ? 50 : 100;
    else this.value = 100 - 100 / (1 + this.avgGain / this.avgLoss);
    return this.value;
  }

  reset(): void {
    this.prev = undefined;
    this.count = 0;
    this.avgGain = 0;
    this.avgLoss = 0;
    this.value = undefined;
  }
}

export function rsi(values: Iterable<number>, period = 14): (number | undefined)[] {
  return runBatch(new RSI(period), values);
}
