import type { Clock } from '../core/clock.js';
import type { FetchLike } from '../core/http.js';
import type { RateLimitOptions } from '../core/rate-limiter.js';
import type { WebSocketConstructor } from '../core/stream.js';

export interface ProviderOptions {
  /** REST base URL override (for a regional endpoint, a proxy, or tests). */
  baseUrl?: string;
  /** WebSocket base URL override. */
  wsUrl?: string;
  /** `fetch` implementation (default: global `fetch`). */
  fetch?: FetchLike;
  /** WebSocket implementation (default: global `WebSocket`, Node 22+). */
  WebSocket?: WebSocketConstructor;
  /** Client-side rate limit, in the provider's weight units. Defaults stay below the documented limits. */
  rateLimit?: RateLimitOptions;
  /** Per-request timeout in ms (default 10 000). */
  timeoutMs?: number;
  /** Retries on network errors, 5xx and 429 (default 2). */
  retries?: number;
  /** Clock override, for tests. */
  clock?: Clock;
}
