import { InvalidArgumentError } from '../core/errors.js';
import { base58Encode } from './base58.js';
import { COMPUTE_BUDGET_PROGRAM } from './keys.js';

export interface CompiledInstruction {
  programIdIndex: number;
  accounts: number[];
  data: Uint8Array;
}

/** A decoded Solana transaction (legacy or v0), as sent on the wire. */
export interface DecodedTransaction {
  signatures: Uint8Array[];
  /** The signed bytes. */
  message: Uint8Array;
  version: 'legacy' | 0;
  header: { requiredSignatures: number; readonlySigned: number; readonlyUnsigned: number };
  /** Static account keys; the first `requiredSignatures` sign, the first one pays the fees. */
  accountKeys: string[];
  recentBlockhash: string;
  instructions: CompiledInstruction[];
  /** v0 only: address lookup tables used. */
  lookups: { table: string; writable: number[]; readonly: number[] }[];
}

class Reader {
  at = 0;
  constructor(private readonly bytes: Uint8Array) {}
  byte(): number {
    if (this.at >= this.bytes.length) throw new InvalidArgumentError('Truncated Solana transaction');
    return this.bytes[this.at++]!;
  }
  take(n: number): Uint8Array {
    if (this.at + n > this.bytes.length) throw new InvalidArgumentError('Truncated Solana transaction');
    const out = this.bytes.slice(this.at, this.at + n);
    this.at += n;
    return out;
  }
  /** compact-u16 length prefix. */
  short(): number {
    let value = 0;
    for (let shift = 0; shift < 21; shift += 7) {
      const b = this.byte();
      value |= (b & 0x7f) << shift;
      if (!(b & 0x80)) return value;
    }
    throw new InvalidArgumentError('Invalid compact-u16 in Solana transaction');
  }
  done(): boolean {
    return this.at === this.bytes.length;
  }
}

export function shortVec(n: number): Uint8Array {
  const out: number[] = [];
  let v = n;
  for (;;) {
    const b = v & 0x7f;
    v >>= 7;
    if (v === 0) {
      out.push(b);
      return Uint8Array.from(out);
    }
    out.push(b | 0x80);
  }
}

function decodeMessage(message: Uint8Array): Omit<DecodedTransaction, 'signatures' | 'message'> {
  const r = new Reader(message);
  const first = message[0] ?? 0;
  let version: 'legacy' | 0 = 'legacy';
  if (first & 0x80) {
    const v = r.byte() & 0x7f;
    if (v !== 0) throw new InvalidArgumentError(`Unsupported Solana message version ${v}`);
    version = 0;
  }
  const header = { requiredSignatures: r.byte(), readonlySigned: r.byte(), readonlyUnsigned: r.byte() };
  const accountKeys = Array.from({ length: r.short() }, () => base58Encode(r.take(32)));
  const recentBlockhash = base58Encode(r.take(32));
  const instructions = Array.from({ length: r.short() }, () => ({
    programIdIndex: r.byte(),
    accounts: Array.from(r.take(r.short())),
    data: r.take(r.short()),
  }));
  const lookups =
    version === 0
      ? Array.from({ length: r.short() }, () => ({ table: base58Encode(r.take(32)), writable: Array.from(r.take(r.short())), readonly: Array.from(r.take(r.short())) }))
      : [];
  if (!r.done()) throw new InvalidArgumentError('Trailing bytes after the Solana message');
  return { version, header, accountKeys, recentBlockhash, instructions, lookups };
}

/** Decode a wire transaction (base64 string or bytes). */
export function decodeTransaction(wire: string | Uint8Array): DecodedTransaction {
  const bytes = typeof wire === 'string' ? new Uint8Array(Buffer.from(wire, 'base64')) : wire;
  const r = new Reader(bytes);
  const signatures = Array.from({ length: r.short() }, () => r.take(64));
  const message = bytes.slice(r.at);
  const decoded = decodeMessage(message);
  if (signatures.length !== decoded.header.requiredSignatures) throw new InvalidArgumentError('Solana transaction: signature count does not match the header');
  for (const ix of decoded.instructions) {
    // Programs of top-level instructions are always static keys (never loaded from a lookup table).
    if (ix.programIdIndex >= decoded.accountKeys.length) throw new InvalidArgumentError('Solana transaction: program id outside the static keys');
  }
  return { signatures, message, ...decoded };
}

/** Wire bytes of a transaction with these signatures. */
export function encodeTransaction(signatures: Uint8Array[], message: Uint8Array): Uint8Array {
  const prefix = shortVec(signatures.length);
  const out = new Uint8Array(prefix.length + 64 * signatures.length + message.length);
  out.set(prefix, 0);
  signatures.forEach((s, i) => out.set(s, prefix.length + 64 * i));
  out.set(message, prefix.length + 64 * signatures.length);
  return out;
}

export const programOf = (tx: DecodedTransaction, ix: CompiledInstruction): string => tx.accountKeys[ix.programIdIndex]!;

/** Programs called by the top-level instructions, in order, without repeats. */
export function topLevelPrograms(tx: DecodedTransaction): string[] {
  return [...new Set(tx.instructions.map((ix) => programOf(tx, ix)))];
}

const u32 = (d: Uint8Array, at: number) => new DataView(d.buffer, d.byteOffset).getUint32(at, true);
const u64 = (d: Uint8Array, at: number) => new DataView(d.buffer, d.byteOffset).getBigUint64(at, true);

/** Default compute limit when a transaction sets none: 200 000 units per instruction, at most 1.4 million. */
const DEFAULT_UNITS = 200_000;
const MAX_UNITS = 1_400_000;

/**
 * The compute budget a transaction asks for, and the priority fee it pays at most, in lamports
 * (`unitPrice` micro-lamports × `unitLimit` / 1e6, rounded up).
 */
export function computeBudget(tx: DecodedTransaction): { unitLimit: number; unitPrice: bigint; priorityFeeLamports: bigint } {
  let unitLimit: number | undefined;
  let unitPrice = 0n;
  let others = 0;
  for (const ix of tx.instructions) {
    if (programOf(tx, ix) !== COMPUTE_BUDGET_PROGRAM) {
      others++;
      continue;
    }
    if (ix.data[0] === 2 && ix.data.length >= 5) unitLimit = u32(ix.data, 1);
    if (ix.data[0] === 3 && ix.data.length >= 9) unitPrice = u64(ix.data, 1);
  }
  const limit = Math.min(unitLimit ?? DEFAULT_UNITS * others, MAX_UNITS);
  const priorityFeeLamports = (unitPrice * BigInt(limit) + 999_999n) / 1_000_000n;
  return { unitLimit: limit, unitPrice, priorityFeeLamports };
}

/** Base58 transaction id: the first signature. */
export const transactionId = (tx: { signatures: Uint8Array[] }): string => base58Encode(tx.signatures[0]!);
