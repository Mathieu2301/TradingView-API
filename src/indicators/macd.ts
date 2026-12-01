import { InvalidArgumentError } from '../core/errors.js';
import { EMA } from './ema.js';
import { checkNumber, runBatch, type Indicator } from './indicator.js';

export interface MACDValue {
  /** Fast EMA minus slow EMA. */
  macd: number;
  /** EMA of the MACD line. */
  signal: number;
  /** MACD minus signal. */
  histogram: number;
}

export interface MACDOptions {
  fast?: number;
  slow?: number;
  signal?: number;
}

/**
 * Moving Average Convergence Divergence (defaults 12, 26, 9). Values start once the signal line
 * is ready, at index slow + signal - 2 (33 with the defaults).
 */
export class MACD implements Indicator<number, MACDValue> {
  readonly fast: number;
  readonly slow: number;
  readonly signal: number;
  private readonly fastEma: EMA;
  private readonly slowEma: EMA;
  private readonly signalEma: EMA;
  value: MACDValue | undefined;

  constructor(options: MACDOptions = {}) {
    this.fast = options.fast ?? 12;
    this.slow = options.slow ?? 26;
    this.signal = options.signal ?? 9;
    if (this.fast >= this.slow) throw new InvalidArgumentError('MACD: fast period must be shorter than slow period');
    this.fastEma = new EMA(this.fast);
    this.slowEma = new EMA(this.slow);
    this.signalEma = new EMA(this.signal);
  }

  next(x: number): MACDValue | undefined {
    checkNumber('MACD', x);
    const fast = this.fastEma.next(x);
    const slow = this.slowEma.next(x);
    if (fast === undefined || slow === undefined) return undefined;
    const macd = fast - slow;
    const signal = this.signalEma.next(macd);
    if (signal === undefined) return undefined;
    this.value = { macd, signal, histogram: macd - signal };
    return this.value;
  }

  reset(): void {
    this.fastEma.reset();
    this.slowEma.reset();
    this.signalEma.reset();
    this.value = undefined;
  }
}

export function macd(values: Iterable<number>, options: MACDOptions = {}): (MACDValue | undefined)[] {
  return runBatch(new MACD(options), values);
}
