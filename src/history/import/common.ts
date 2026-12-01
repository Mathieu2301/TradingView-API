import { systemClock } from '../../core/clock.js';
import { AuthenticationError, ProviderError, RateLimitError, type TickwireError } from '../../core/errors.js';
import { HttpClient, retryAfterMs } from '../../core/http.js';
import { RateLimiter, type RateLimitOptions } from '../../core/rate-limiter.js';
import { isRecord } from '../../core/util.js';
import type { ProviderOptions } from '../../providers/options.js';
import { resolveTime } from '../../series/time.js';
import type { FillQuery } from '../fill.js';

/** Options shared by every fill importer: the query plus the usual transport overrides. */
export interface ImportOptions extends FillQuery, Omit<ProviderOptions, 'wsUrl' | 'WebSocket'> {}

export function env(name: string): string | undefined {
  return typeof process !== 'undefined' ? process.env[name] : undefined;
}

/** First defined value, or an AuthenticationError naming what to set. */
export function credential(provider: string, value: string | undefined, envName: string, option: string): string {
  const v = value ?? env(envName);
  if (!v) throw new AuthenticationError(`${provider}: missing ${option}. Set ${envName} or pass ${option} (a read-only key is enough).`, { provider });
  return v;
}

export function range(options: FillQuery, now: number): { from: number; to: number } {
  return {
    from: options.from === undefined ? 0 : resolveTime(options.from, now),
    to: options.to === undefined ? now : resolveTime(options.to, now),
  };
}

function bodyMessage(body: unknown): string | undefined {
  if (isRecord(body)) {
    for (const k of ['msg', 'message', 'error']) if (typeof body[k] === 'string') return body[k] as string;
  }
  return typeof body === 'string' && body.trim() ? body.trim().slice(0, 160) : undefined;
}

export function client(provider: string, baseUrl: string, options: ImportOptions, rateLimit: RateLimitOptions, auth?: (status: number, body: unknown) => boolean): HttpClient {
  const clock = options.clock ?? systemClock;
  return new HttpClient({
    provider,
    baseUrl: options.baseUrl ?? baseUrl,
    limiter: new RateLimiter(options.rateLimit ?? rateLimit, clock),
    clock,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.retries !== undefined ? { retries: options.retries } : {}),
    mapError: (status, body, headers): TickwireError | undefined => {
      const message = bodyMessage(body);
      if (status === 401 || status === 403 || auth?.(status, body)) {
        return new AuthenticationError(`${provider}: credentials rejected (HTTP ${status}${message ? `: ${message}` : ''})`, { provider });
      }
      if (status === 429 || status === 418) {
        const after = retryAfterMs(headers);
        return new RateLimitError(`${provider}: rate limited (HTTP ${status})`, { provider, ...(after !== undefined ? { retryAfterMs: after } : {}) });
      }
      if (message) return new ProviderError(`${provider}: ${message}`, { provider, status });
      return undefined;
    },
  });
}
