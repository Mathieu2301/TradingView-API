import { type Clock, systemClock } from './clock.js';
import { NetworkError, ProviderError, RateLimitError, TickwireError } from './errors.js';
import type { RateLimiter } from './rate-limiter.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type Query = Record<string, string | number | boolean | undefined>;

export interface HttpClientOptions {
  provider: string;
  baseUrl: string;
  limiter: RateLimiter;
  fetch?: FetchLike;
  clock?: Clock;
  /** Per-request timeout in ms (default 10 000). */
  timeoutMs?: number;
  /** Retries on network errors, 5xx and 429 (default 2). */
  retries?: number;
  headers?: Record<string, string>;
  /**
   * Turn a non-2xx answer into an error. Return `undefined` to fall back to the default mapping.
   * `body` is the parsed JSON when possible, otherwise the raw text.
   */
  mapError?: (status: number, body: unknown, headers: Headers) => TickwireError | undefined;
}

export interface RequestOptions {
  /** Rate-limit weight of this request (default 1). */
  weight?: number;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

/** A request about to be sent; `sign` may add headers or change the URL and body (called again on each retry). */
export interface PreparedRequest {
  method: HttpMethod;
  url: string;
  body?: string;
  headers: Record<string, string>;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface SendOptions extends RequestOptions {
  method?: HttpMethod;
  /** Override the client's retry count for this request (0 for a request that must not be sent twice). */
  retries?: number;
  query?: Query;
  body?: string;
  /** Called before every attempt, so timestamps and nonces are fresh on retries. */
  sign?: (request: PreparedRequest) => PreparedRequest | Promise<PreparedRequest>;
}

export interface SendResult<T> {
  data: T;
  headers: Headers;
}

/** Small JSON-over-HTTP client: rate limiting, timeouts, retries with backoff, typed errors. */
export class HttpClient {
  private readonly options: Required<Omit<HttpClientOptions, 'mapError' | 'headers'>> &
    Pick<HttpClientOptions, 'mapError' | 'headers'>;

  constructor(options: HttpClientOptions) {
    const fetchImpl = options.fetch ?? (globalThis.fetch as FetchLike | undefined);
    if (!fetchImpl) throw new TickwireError('No fetch implementation available: pass one in the provider options');
    this.options = {
      clock: systemClock,
      timeoutMs: 10_000,
      retries: 2,
      ...options,
      fetch: fetchImpl,
    };
  }

  url(path: string, query: Query = {}): string {
    const url = new URL(path, this.options.baseUrl.endsWith('/') ? this.options.baseUrl : `${this.options.baseUrl}/`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  async get<T = unknown>(path: string, query: Query = {}, request: RequestOptions = {}): Promise<T> {
    return (await this.send<T>(path, { ...request, query })).data;
  }

  /** Any method, optional per-attempt signing; returns the parsed body and the response headers. */
  async send<T = unknown>(path: string, request: SendOptions = {}): Promise<SendResult<T>> {
    const { limiter, clock } = this.options;
    const retries = request.retries ?? this.options.retries;
    const url = this.url(path, request.query);
    for (let attempt = 0; ; attempt++) {
      await limiter.acquire(request.weight ?? 1, request.signal);
      try {
        return (await this.once(await prepare(url, request), request.signal)) as SendResult<T>;
      } catch (error) {
        if (!isRetryable(error) || attempt >= retries || request.signal?.aborted) throw error;
        let delay = Math.min(250 * 2 ** attempt, 5_000);
        if (error instanceof RateLimitError) {
          delay = error.retryAfterMs ?? Math.max(delay, 1_000);
          limiter.pauseFor(delay);
        }
        await clock.sleep(delay, request.signal);
      }
    }
  }

  private async once(request: PreparedRequest, signal: AbortSignal | undefined): Promise<SendResult<unknown>> {
    const { provider, timeoutMs } = this.options;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutMs} ms`)), timeoutMs);
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    let response: Response;
    let text: string;
    try {
      response = await this.options.fetch(request.url, {
        method: request.method,
        headers: { accept: 'application/json', ...this.options.headers, ...request.headers },
        body: request.body,
        signal: controller.signal,
      });
      text = await response.text();
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      throw new NetworkError(`${provider}: request failed (${(error as Error).message ?? String(error)})`, {
        provider,
        cause: error,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }

    let body: unknown = text;
    try {
      body = text === '' ? undefined : JSON.parse(text);
    } catch {
      // keep raw text
    }

    if (!response.ok) {
      const mapped = this.options.mapError?.(response.status, body, response.headers);
      if (mapped) throw mapped;
      throw defaultHttpError(provider, response.status, body, response.headers);
    }
    if (typeof body === 'string') {
      throw new ProviderError(`${provider}: expected JSON, got ${JSON.stringify(text.slice(0, 120))}`, {
        provider,
        status: response.status,
      });
    }
    return { data: body, headers: response.headers };
  }
}

async function prepare(url: string, request: SendOptions): Promise<PreparedRequest> {
  const prepared: PreparedRequest = {
    method: request.method ?? 'GET',
    url,
    headers: { ...request.headers },
    ...(request.body !== undefined ? { body: request.body } : {}),
  };
  return request.sign ? request.sign(prepared) : prepared;
}

function isRetryable(error: unknown): boolean {
  return (
    error instanceof NetworkError ||
    (error instanceof RateLimitError && error.retryAfterMs !== Infinity) ||
    (error instanceof ProviderError && error.status !== undefined && error.status >= 500)
  );
}

export function retryAfterMs(headers: Headers): number | undefined {
  const value = headers.get('retry-after');
  if (value === null) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

export function defaultHttpError(provider: string, status: number, body: unknown, headers: Headers): TickwireError {
  const detail = typeof body === 'string' ? body.slice(0, 200) : JSON.stringify(body)?.slice(0, 200);
  if (status === 429) {
    const after = retryAfterMs(headers);
    return new RateLimitError(`${provider}: rate limited (HTTP 429)`, {
      provider,
      ...(after !== undefined ? { retryAfterMs: after } : {}),
    });
  }
  return new ProviderError(`${provider}: HTTP ${status}${detail ? ` ${detail}` : ''}`, { provider, status });
}
