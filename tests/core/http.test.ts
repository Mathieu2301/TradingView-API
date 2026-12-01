import { describe, expect, it } from 'vitest';
import { HttpClient, NetworkError, ProviderError, RateLimitError, RateLimiter } from '../../src/index.js';
import { flush, instantClock, mockFetch } from '../helpers.js';

function client(fetch: ReturnType<typeof mockFetch>['fetch'], extra: Partial<ConstructorParameters<typeof HttpClient>[0]> = {}) {
  const clock = instantClock();
  return {
    clock,
    http: new HttpClient({
      provider: 'test',
      baseUrl: 'https://api.example.com/base',
      limiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }, clock),
      clock,
      fetch,
      ...extra,
    }),
  };
}

describe('HttpClient', () => {
  it('builds URLs and skips undefined query values', () => {
    const { http } = client(mockFetch([]).fetch);
    expect(http.url('/v1/x', { a: 1, b: undefined, c: 'd e' })).toBe('https://api.example.com/v1/x?a=1&c=d+e');
    expect(http.url('v1/x')).toBe('https://api.example.com/base/v1/x');
  });

  it('parses JSON and sends headers', async () => {
    const m = mockFetch([{ match: '/ok', body: { hello: 'world' } }]);
    const { http } = client(m.fetch, { headers: { 'x-key': 'k' } });
    await expect(http.get('/ok')).resolves.toEqual({ hello: 'world' });
    expect(m.calls[0]!.headers).toMatchObject({ accept: 'application/json', 'x-key': 'k' });
  });

  it('retries 5xx with backoff, then succeeds', async () => {
    const m = mockFetch([
      { match: '/x', status: 502, body: 'bad gateway' },
      { match: '/x', status: 503, body: 'unavailable' },
      { match: '/x', body: [1] },
    ]);
    const { http, clock } = client(m.fetch);
    await expect(http.get('/x')).resolves.toEqual([1]);
    expect(m.calls).toHaveLength(3);
    expect(clock.slept).toEqual([250, 500]);
  });

  it('gives up after the retry budget', async () => {
    const m = mockFetch([{ match: '/x', status: 500, body: 'boom', repeat: true }]);
    const { http } = client(m.fetch, { retries: 1 });
    await expect(http.get('/x')).rejects.toMatchObject({ name: 'ProviderError', status: 500 });
    expect(m.calls).toHaveLength(2);
  });

  it('honours Retry-After on 429', async () => {
    const m = mockFetch([
      { match: '/x', status: 429, body: {}, headers: { 'retry-after': '3' } },
      { match: '/x', body: { ok: true } },
    ]);
    const { http, clock } = client(m.fetch);
    await expect(http.get('/x')).resolves.toEqual({ ok: true });
    expect(clock.slept).toContain(3000);
  });

  it('surfaces 429 as RateLimitError when retries run out', async () => {
    const m = mockFetch([{ match: '/x', status: 429, body: {}, headers: { 'retry-after': '2' }, repeat: true }]);
    const { http } = client(m.fetch, { retries: 0 });
    const error = await http.get('/x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect((error as RateLimitError).retryAfterMs).toBe(2000);
  });

  it('does not retry 4xx', async () => {
    const m = mockFetch([{ match: '/x', status: 400, body: { message: 'bad' }, repeat: true }]);
    const { http } = client(m.fetch);
    await expect(http.get('/x')).rejects.toBeInstanceOf(ProviderError);
    expect(m.calls).toHaveLength(1);
  });

  it('wraps network failures', async () => {
    const { http } = client(async () => {
      throw new TypeError('fetch failed');
    }, { retries: 0 });
    const error = await http.get('/x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect((error as Error).message).toContain('fetch failed');
  });

  it('times out slow requests', async () => {
    const hang = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    const { http } = client(hang, { timeoutMs: 20, retries: 0 });
    await expect(http.get('/x')).rejects.toThrow(/Timed out after 20 ms/);
  });

  it('stops on caller abort without retrying', async () => {
    let calls = 0;
    const hang = (_url: string, init?: RequestInit) => {
      calls++;
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    };
    const { http } = client(hang);
    const controller = new AbortController();
    const pending = http.get('/x', {}, { signal: controller.signal });
    await flush();
    expect(calls).toBe(1);
    controller.abort(new Error('user abort'));
    await expect(pending).rejects.toThrow('user abort');
    expect(calls).toBe(1);
  });

  it('uses the provider error mapping', async () => {
    const m = mockFetch([{ match: '/x', status: 400, body: { msg: 'Invalid symbol.' } }]);
    const { http } = client(m.fetch, {
      mapError: (status, body) => new ProviderError(`mapped ${status} ${(body as { msg: string }).msg}`, { status }),
    });
    await expect(http.get('/x')).rejects.toThrow('mapped 400 Invalid symbol.');
  });

  it('rejects non-JSON success bodies', async () => {
    const m = mockFetch([{ match: '/x', body: '<html>maintenance</html>' }]);
    const { http } = client(m.fetch);
    await expect(http.get('/x')).rejects.toThrow(/expected JSON/);
  });
});
