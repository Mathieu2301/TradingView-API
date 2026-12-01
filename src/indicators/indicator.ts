import { InvalidArgumentError } from '../core/errors.js';

/**
 * Incremental indicator: feed one input at a time with `next`, get the new value
 * (`undefined` while the indicator is warming up).
 */
export interface Indicator<I, O> {
  next(input: I): O | undefined;
  /** Last value returned by `next`. */
  readonly value: O | undefined;
  /** Forget every input. */
  reset(): void;
}

export function checkPeriod(name: string, period: number, min = 1): void {
  if (!Number.isInteger(period) || period < min) {
    throw new InvalidArgumentError(`${name}: period must be an integer >= ${min} (got ${period})`);
  }
}

export function checkNumber(name: string, value: number): void {
  if (!Number.isFinite(value)) throw new InvalidArgumentError(`${name}: input must be a finite number (got ${value})`);
}

/** Run an incremental indicator over a series: one output per input, `undefined` during warm-up. */
export function runBatch<I, O>(indicator: Indicator<I, O>, inputs: Iterable<I>): (O | undefined)[] {
  const out: (O | undefined)[] = [];
  for (const input of inputs) out.push(indicator.next(input));
  return out;
}
