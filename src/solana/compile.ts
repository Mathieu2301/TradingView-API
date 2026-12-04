import { InvalidArgumentError } from '../core/errors.js';
import { base58Decode } from './base58.js';
import { addressBytes, COMPUTE_BUDGET_PROGRAM } from './keys.js';
import { encodeTransaction, shortVec } from './tx.js';

export const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

/** An instruction before compilation: program, accounts with their roles, raw data. */
export interface InstructionInput {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: Uint8Array;
}

interface Meta {
  signer: boolean;
  writable: boolean;
  program: boolean;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function collect(payer: string, instructions: InstructionInput[]): Map<string, Meta> {
  const metas = new Map<string, Meta>([[payer, { signer: true, writable: true, program: false }]]);
  const merge = (key: string, m: Partial<Meta>) => {
    const old = metas.get(key) ?? { signer: false, writable: false, program: false };
    metas.set(key, { signer: old.signer || !!m.signer, writable: old.writable || !!m.writable, program: old.program || !!m.program });
  };
  for (const ix of instructions) {
    merge(ix.programId, { program: true });
    for (const a of ix.accounts) merge(a.pubkey, { signer: a.isSigner, writable: a.isWritable });
  }
  return metas;
}

/**
 * Compile instructions into a v0 message: the payer first, then the other signers, then the other accounts;
 * accounts found in the given lookup tables are loaded from them (never signers or called programs).
 */
export function compileV0Message(payer: string, instructions: InstructionInput[], recentBlockhash: string, lookupTables: Record<string, string[]> = {}): Uint8Array {
  const metas = collect(payer, instructions);
  const tables = Object.entries(lookupTables).map(([table, addresses]) => ({ table, addresses, writable: [] as number[], readonly: [] as number[], wKeys: [] as string[], rKeys: [] as string[] }));
  const statics: string[] = [];
  for (const [key, m] of metas) {
    const t = m.signer || m.program ? undefined : tables.find((tb) => tb.addresses.includes(key));
    if (!t) {
      statics.push(key);
      continue;
    }
    const index = t.addresses.indexOf(key);
    if (m.writable) {
      t.writable.push(index);
      t.wKeys.push(key);
    } else {
      t.readonly.push(index);
      t.rKeys.push(key);
    }
  }
  const rank = (k: string) => {
    const m = metas.get(k)!;
    if (k === payer) return 0;
    return m.signer ? (m.writable ? 1 : 2) : m.writable ? 3 : 4;
  };
  statics.sort((a, b) => rank(a) - rank(b));
  const used = tables.filter((t) => t.writable.length || t.readonly.length);
  const keys = [...statics, ...used.flatMap((t) => t.wKeys), ...used.flatMap((t) => t.rKeys)];
  const index = new Map(keys.map((k, i) => [k, i]));
  if (keys.length > 256) throw new InvalidArgumentError('Solana transaction: too many accounts');
  const signers = statics.filter((k) => metas.get(k)!.signer);
  const header = Uint8Array.of(
    signers.length,
    signers.filter((k) => !metas.get(k)!.writable).length,
    statics.filter((k) => !metas.get(k)!.signer && !metas.get(k)!.writable).length,
  );
  const parts: Uint8Array[] = [Uint8Array.of(0x80), header, shortVec(statics.length), ...statics.map((k) => addressBytes(k)), base58Decode(recentBlockhash), shortVec(instructions.length)];
  for (const ix of instructions) {
    parts.push(Uint8Array.of(index.get(ix.programId)!), shortVec(ix.accounts.length), Uint8Array.from(ix.accounts.map((a) => index.get(a.pubkey)!)), shortVec(ix.data.length), ix.data);
  }
  parts.push(shortVec(used.length));
  for (const t of used) parts.push(addressBytes(t.table, 'lookup table'), shortVec(t.writable.length), Uint8Array.from(t.writable), shortVec(t.readonly.length), Uint8Array.from(t.readonly));
  return concat(parts);
}

/** A wire transaction with empty signatures, ready for a wallet to sign. */
export function unsignedTransaction(message: Uint8Array): Uint8Array {
  return encodeTransaction([new Uint8Array(64)], message);
}

/** ComputeBudget SetComputeUnitLimit. */
export function computeUnitLimitInstruction(units: number): InstructionInput {
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programId: COMPUTE_BUDGET_PROGRAM, accounts: [], data };
}

/** ComputeBudget SetComputeUnitPrice, in micro-lamports per compute unit. */
export function computeUnitPriceInstruction(microLamports: bigint): InstructionInput {
  const data = new Uint8Array(9);
  data[0] = 3;
  new DataView(data.buffer).setBigUint64(1, microLamports, true);
  return { programId: COMPUTE_BUDGET_PROGRAM, accounts: [], data };
}

/** A memo (no signer required), used to tag a swap with its client order id. */
export function memoInstruction(text: string): InstructionInput {
  return { programId: MEMO_PROGRAM, accounts: [], data: new TextEncoder().encode(text) };
}
