import { InvalidArgumentError, ProviderError } from './errors.js';

/** A point in time: `Date`, ms since epoch, or an ISO 8601 string. */
export type TimeInput = Date | number | string;

export function toMs(value: TimeInput, field = 'time'): number {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw new InvalidArgumentError(`Invalid ${field}: ${String(value)}`);
  return ms;
}

/** Parse a numeric field from a provider payload (numbers are often sent as strings). */
export function num(value: unknown, field: string, provider: string): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n)) throw new ProviderError(`Unexpected ${field} in ${provider} payload: ${JSON.stringify(value)}`, { provider });
  return n;
}

/** Parse an ISO 8601 / RFC 3339 timestamp from a provider payload. */
export function isoMs(value: unknown, field: string, provider: string): number {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw new ProviderError(`Unexpected ${field} in ${provider} payload: ${JSON.stringify(value)}`, { provider });
  return ms;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
