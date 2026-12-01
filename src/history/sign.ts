// HMAC signing with WebCrypto (Node 20+, Bun, Deno): no runtime dependency.
const encoder = new TextEncoder();

function subtle(): SubtleCrypto {
  const c = globalThis.crypto?.subtle;
  if (!c) throw new Error('WebCrypto is not available in this runtime');
  return c;
}

type Bytes = Uint8Array<ArrayBuffer>;

function bytes(data: string | Bytes): Bytes {
  return typeof data === 'string' ? (encoder.encode(data) as Bytes) : data;
}

export async function hmac(hash: 'SHA-256' | 'SHA-512', key: string | Bytes, data: string | Bytes): Promise<Bytes> {
  const k = await subtle().importKey('raw', bytes(key), { name: 'HMAC', hash }, false, ['sign']);
  return new Uint8Array(await subtle().sign('HMAC', k, bytes(data)));
}

export async function sha256(data: string | Bytes): Promise<Bytes> {
  return new Uint8Array(await subtle().digest('SHA-256', bytes(data)));
}

export function concat(a: Bytes, b: Bytes): Bytes {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

export const toHex = (b: Bytes): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const toBase64 = (b: Bytes): string => btoa(String.fromCharCode(...b));
export function fromBase64(s: string): Bytes {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
