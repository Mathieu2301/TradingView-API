import { InvalidArgumentError } from '../core/errors.js';
import { parseTimeframe, type Timeframe } from '../core/timeframe.js';
import { toMs, type TimeInput } from '../core/util.js';

const DURATION_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/**
 * A relative duration: a count followed by a unit. `s`, `m` (minutes), `h`, `d`, `w`, `mo` or `M` (calendar
 * months), `y` (calendar years). Examples: `90m`, `12h`, `7d`, `6mo`, `1y`.
 */
export type Duration = string;

/** Point in time `duration` before `now`. Months and years follow the UTC calendar. */
export function ago(duration: Duration, now: number = Date.now()): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(mo|M|y|[smhdw])\s*$/.exec(duration);
  if (!match) throw new InvalidArgumentError(`Invalid duration "${duration}" (expected e.g. 90m, 12h, 7d, 2w, 6mo, 1y)`);
  const count = Number(match[1]);
  const unit = match[2]!;
  if (unit === 'mo' || unit === 'M' || unit === 'y') {
    if (!Number.isInteger(count)) throw new InvalidArgumentError(`Invalid duration "${duration}": months and years must be whole`);
    return addMonths(now, -(unit === 'y' ? 12 * count : count));
  }
  return now - count * DURATION_MS[unit]!;
}

/** A `TimeInput`, or a duration counted back from `now` (`7d`, `6mo`). */
export function resolveTime(value: TimeInput | Duration, now: number = Date.now()): number {
  if (typeof value === 'string' && /^\s*\d+(?:\.\d+)?\s*(mo|M|y|[smhdw])\s*$/.test(value)) return ago(value, now);
  return toMs(value);
}

function addMonths(time: number, months: number): number {
  const d = new Date(time);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), lastDay));
  target.setUTCHours(d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
  return target.getTime();
}

/** Open time of the period containing `time` (UTC; weeks start on Monday; months on the 1st). */
export function periodFloor(time: number, timeframe: Timeframe): number {
  const { unit, count, ms } = parseTimeframe(timeframe);
  if (unit === 'M') {
    const d = new Date(time);
    const index = d.getUTCFullYear() * 12 + d.getUTCMonth();
    const start = index - (((index % count) + count) % count);
    return Date.UTC(Math.floor(start / 12), start % 12, 1);
  }
  if (unit === 'w') {
    const monday = 4 * 86_400_000; // 1970-01-05 was a Monday
    return Math.floor((time - monday) / ms) * ms + monday;
  }
  return Math.floor(time / ms) * ms;
}

/** Open time of the period after the one opening at `time`. */
export function nextPeriod(time: number, timeframe: Timeframe): number {
  const { unit, count, ms } = parseTimeframe(timeframe);
  if (unit === 'M') {
    const d = new Date(time);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + count, 1);
  }
  return time + ms;
}
