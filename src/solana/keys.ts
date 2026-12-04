import { createHash, createPrivateKey, createPublicKey, sign as edSign, verify as edVerify, type KeyObject } from 'node:crypto';
import { AuthenticationError, InvalidArgumentError } from '../core/errors.js';
import { base58Decode, base58Encode } from './base58.js';

export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const ASSOCIATED_TOKEN_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';

/** The 32 bytes of a base58 address (public key), or an InvalidArgumentError. */
export function addressBytes(address: string, what = 'address'): Uint8Array {
  let bytes: Uint8Array;
  try {
    bytes = base58Decode(address);
  } catch {
    throw new InvalidArgumentError(`Invalid Solana ${what}: ${address}`);
  }
  if (bytes.length !== 32) throw new InvalidArgumentError(`Invalid Solana ${what}: ${address} (expected 32 bytes)`);
  return bytes;
}

export function isAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 32 || value.length > 44) return false;
  try {
    return base58Decode(value).length === 32;
  } catch {
    return false;
  }
}

// Ed25519 curve check (is a 32-byte string a valid point?), needed to derive program addresses.
const P = 2n ** 255n - 19n;
const mod = (a: bigint) => ((a % P) + P) % P;
function pow(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = mod(base);
  for (let e = exp; e > 0n; e >>= 1n) {
    if (e & 1n) result = (result * b) % P;
    b = (b * b) % P;
  }
  return result;
}
const D = mod(-121665n * pow(121666n, P - 2n));

/** True when the bytes decode to a point of the ed25519 curve (a key that has a private key). */
export function isOnCurve(bytes: Uint8Array): boolean {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i]! & 0x7f : bytes[i]!);
  const y2 = (y * y) % P;
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  if (v === 0n) return u === 0n;
  const x2 = (u * pow(v, P - 2n)) % P;
  if (x2 === 0n) return true;
  return pow(x2, (P - 1n) / 2n) === 1n;
}

const PDA_MARKER = new TextEncoder().encode('ProgramDerivedAddress');

/** `findProgramAddress`: the first bump (255 down) whose hash is off the curve. */
export function findProgramAddress(seeds: Uint8Array[], programId: string): { address: string; bump: number } {
  const program = addressBytes(programId, 'program id');
  for (let bump = 255; bump >= 0; bump--) {
    const h = createHash('sha256');
    for (const s of seeds) h.update(s);
    h.update(Uint8Array.of(bump)).update(program).update(PDA_MARKER);
    const digest = new Uint8Array(h.digest());
    if (!isOnCurve(digest)) return { address: base58Encode(digest), bump };
  }
  throw new InvalidArgumentError('No program address found for these seeds');
}

/** The owner's associated token account for a mint (Token or Token-2022 program). */
export function associatedTokenAddress(owner: string, mint: string, tokenProgram: string = TOKEN_PROGRAM): string {
  return findProgramAddress([addressBytes(owner, 'owner'), addressBytes(tokenProgram, 'token program'), addressBytes(mint, 'mint')], ASSOCIATED_TOKEN_PROGRAM).address;
}

const PKCS8_ED25519 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
const SPKI_ED25519 = Uint8Array.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Secret key bytes from a `solana-keygen` JSON array or a base58 string (64-byte keypair or 32-byte seed). */
function secretBytes(text: string): Uint8Array {
  const t = text.trim();
  if (t.startsWith('[')) {
    let values: unknown;
    try {
      values = JSON.parse(t);
    } catch {
      throw new InvalidArgumentError('Solana key: invalid JSON array');
    }
    if (!Array.isArray(values) || !values.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) throw new InvalidArgumentError('Solana key: expected an array of bytes');
    return Uint8Array.from(values as number[]);
  }
  try {
    return base58Decode(t);
  } catch {
    throw new InvalidArgumentError('Solana key: expected a JSON byte array or a base58 string');
  }
}

/**
 * A local ed25519 key that signs Solana transactions. The secret stays inside a Node `KeyObject`: it is never
 * exposed, logged or serialised by this object.
 */
export class SolanaSigner {
  readonly publicKey: string;
  readonly #key: KeyObject;

  private constructor(key: KeyObject) {
    this.#key = key;
    const spki = new Uint8Array(createPublicKey(key).export({ format: 'der', type: 'spki' }));
    this.publicKey = base58Encode(spki.slice(-32));
  }

  /** From a key text: a `solana-keygen` JSON array of 64 bytes, or base58 (64-byte keypair as wallets export it, or 32-byte seed). */
  static fromSecret(text: string): SolanaSigner {
    const bytes = secretBytes(text);
    if (bytes.length !== 64 && bytes.length !== 32) throw new InvalidArgumentError(`Solana key: expected 64 or 32 bytes, got ${bytes.length}`);
    const signer = new SolanaSigner(createPrivateKey({ key: Buffer.from(concat(PKCS8_ED25519, bytes.slice(0, 32))), format: 'der', type: 'pkcs8' }));
    if (bytes.length === 64 && base58Encode(bytes.slice(32)) !== signer.publicKey) throw new InvalidArgumentError('Solana key: the public half does not match the secret half');
    bytes.fill(0);
    return signer;
  }

  /** From an environment variable (default `SOLANA_HOT_WALLET_KEY`). */
  static fromEnv(name = 'SOLANA_HOT_WALLET_KEY'): SolanaSigner {
    const text = typeof process !== 'undefined' ? process.env[name] : undefined;
    if (!text) throw new AuthenticationError(`solana: missing hot wallet key. Set ${name} (a dedicated wallet holding small funds, never your main wallet).`, { provider: 'solana' });
    return SolanaSigner.fromSecret(text);
  }

  /** A new random key (tests, devnet). */
  static generate(): SolanaSigner {
    return SolanaSigner.fromSecret(base58Encode(globalThis.crypto.getRandomValues(new Uint8Array(32))));
  }

  sign(message: Uint8Array): Uint8Array {
    return new Uint8Array(edSign(null, message, this.#key));
  }

  toJSON(): { publicKey: string } {
    return { publicKey: this.publicKey };
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `SolanaSigner(${this.publicKey})`;
  }
}

/** Check an ed25519 signature made by `address` over `message`. */
export function verifySignature(address: string, message: Uint8Array, signature: Uint8Array): boolean {
  const key = createPublicKey({ key: Buffer.from(concat(SPKI_ED25519, addressBytes(address))), format: 'der', type: 'spki' });
  return edVerify(null, message, key, signature);
}
