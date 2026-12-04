import { InvalidArgumentError } from './errors.js';
import type { FetchLike } from './http.js';

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/** `true` for localhost, 127.x.x.x and [::1]. */
export function isLoopback(hostname: string): boolean {
  return LOOPBACK.test(hostname);
}

/**
 * `fetch` for a gateway running on this machine with a self-signed certificate (the IBKR Client Portal Gateway
 * ships one). Certificate checks are skipped for loopback addresses only: any other host throws, so this can
 * never weaken a connection that leaves the machine. Plain `http://` URLs go to the global `fetch`.
 */
export function loopbackFetch(): FetchLike {
  return async (input, init = {}) => {
    const url = new URL(input);
    if (url.protocol === 'http:') return globalThis.fetch(input, init);
    if (!isLoopback(url.hostname)) throw new InvalidArgumentError(`loopbackFetch only reaches this machine, not ${url.hostname}`);
    const { request } = await import('node:https');
    const headers = new Headers(init.headers);
    const body = typeof init.body === 'string' ? init.body : undefined;
    if (body !== undefined) headers.set('content-length', String(Buffer.byteLength(body)));
    return new Promise<Response>((resolve, reject) => {
      const req = request(
        url,
        { method: init.method ?? 'GET', headers: Object.fromEntries(headers.entries()), rejectUnauthorized: false, signal: init.signal ?? undefined },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('error', reject);
          res.on('end', () => {
            const out = new Headers();
            for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) out.set(k, Array.isArray(v) ? v.join(', ') : v);
            const status = res.statusCode ?? 0;
            const text = Buffer.concat(chunks);
            resolve(new Response(status === 204 || status === 304 ? null : text, { status, headers: out }));
          });
        },
      );
      req.on('error', (error: Error & { code?: string }) => {
        if (error.name === 'AbortError') return reject(error);
        const why = error.code === 'ECONNREFUSED' ? 'nothing is listening there, is the gateway started?' : error.code ?? error.message;
        reject(new Error(`${url.origin}: ${why}`, { cause: error }));
      });
      if (body !== undefined) req.write(body);
      req.end();
    });
  };
}
