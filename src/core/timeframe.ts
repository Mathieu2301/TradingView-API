import { InvalidArgumentError } from './errors.js';

/**
 * Candle period: a count followed by a unit.
 * `s` seconds, `m` minutes, `h` hours, `d` days, `w` weeks, `M` months (calendar).
 * Examples: `1m`, `5m`, `1h`, `4h`, `1d`, `1w`, `1M`.
 */
export type Timeframe = `${number}${'s' | 'm' | 'h' | 'd' | 'w' | 'M'}`;

export type TimeframeUnit = 's' | 'm' | 'h' | 'd' | 'w' | 'M';

export interface ParsedTimeframe {
  readonly count: number;
  readonly unit: TimeframeUnit;
  /** Duration in ms. Months count as 30 days (only used for paging estimates). */
  readonly ms: number;
}

const UNIT_MS: Record<TimeframeUnit, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
  M: 2_592_000_000,
};

export function parseTimeframe(timeframe: string): ParsedTimeframe {
  const match = /^([1-9]\d*)([smhdwM])$/.exec(timeframe);
  if (!match) throw new InvalidArgumentError(`Invalid timeframe "${timeframe}" (expected e.g. 1m, 15m, 1h, 1d, 1w, 1M)`);
  const count = Number(match[1]);
  const unit = match[2] as TimeframeUnit;
  return { count, unit, ms: count * UNIT_MS[unit] };
}

/** Duration of a timeframe in ms (months count as 30 days). */
export function timeframeToMs(timeframe: string): number {
  return parseTimeframe(timeframe).ms;
}
