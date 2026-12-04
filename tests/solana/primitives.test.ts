import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  associatedTokenAddress,
  base58Decode,
  base58Encode,
  decodeTransaction,
  findProgramAddress,
  fromRaw,
  isAddress,
  SolanaSigner,
  SOL_MINT,
  toRaw,
  TokenBook,
  USDC_MINT,
  verifySignature,
} from '../../src/index.js';
import { compileV0Message, computeUnitLimitInstruction, computeUnitPriceInstruction, memoInstruction, MEMO_PROGRAM, unsignedTransaction } from '../../src/solana/compile.js';
import { isOnCurve, TOKEN_PROGRAM } from '../../src/solana/keys.js';
import { computeBudget, topLevelPrograms } from '../../src/solana/tx.js';

// RFC 8032, test 1: ed25519 secret, public key and the signature of the empty message.
const RFC_SECRET = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const RFC_PUBLIC = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
const RFC_SIGNATURE = 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b';
const hex = (h: string) => Uint8Array.from(Buffer.from(h, 'hex'));
const rfcSigner = () => SolanaSigner.fromSecret(base58Encode(hex(RFC_SECRET)));

describe('base58', () => {
  it('round trips, keeps leading zeros and rejects other characters', () => {
    const bytes = Uint8Array.of(0, 0, 1, 2, 255);
    expect(base58Decode(base58Encode(bytes))).toEqual(bytes);
    expect(base58Encode(new Uint8Array(32))).toBe('11111111111111111111111111111111');
    expect(base58Decode('11111111111111111111111111111111')).toEqual(new Uint8Array(32));
    expect(() => base58Decode('0OIl')).toThrow();
  });

  it('tells addresses from other text', () => {
    expect(isAddress(USDC_MINT)).toBe(true);
    expect(isAddress('USDC')).toBe(false);
    expect(isAddress(42)).toBe(false);
  });
});

describe('program addresses', () => {
  it('derives the associated token account off the curve', () => {
    // Same derivation checked against a real wallet's USDC account on mainnet.
    const owner = base58Encode(hex(RFC_PUBLIC));
    const ata = associatedTokenAddress(owner, USDC_MINT);
    expect(ata).toBe(associatedTokenAddress(owner, USDC_MINT, TOKEN_PROGRAM));
    expect(isOnCurve(base58Decode(ata))).toBe(false);
    expect(isOnCurve(hex(RFC_PUBLIC))).toBe(true);
    expect(associatedTokenAddress(owner, SOL_MINT)).not.toBe(ata);
    const { bump } = findProgramAddress([base58Decode(owner)], TOKEN_PROGRAM);
    expect(bump).toBeGreaterThanOrEqual(0);
    expect(bump).toBeLessThanOrEqual(255);
  });
});

describe('SolanaSigner', () => {
  it('signs like RFC 8032 and verifies', () => {
    const signer = rfcSigner();
    expect(signer.publicKey).toBe(base58Encode(hex(RFC_PUBLIC)));
    const sig = signer.sign(new Uint8Array());
    expect(Buffer.from(sig).toString('hex')).toBe(RFC_SIGNATURE);
    expect(verifySignature(signer.publicKey, new Uint8Array(), sig)).toBe(true);
    expect(verifySignature(signer.publicKey, Uint8Array.of(1), sig)).toBe(false);
  });

  it('reads keypair formats and refuses a mismatched public half', () => {
    const pair = new Uint8Array([...hex(RFC_SECRET), ...hex(RFC_PUBLIC)]);
    expect(SolanaSigner.fromSecret(JSON.stringify([...pair])).publicKey).toBe(rfcSigner().publicKey);
    expect(SolanaSigner.fromSecret(base58Encode(pair)).publicKey).toBe(rfcSigner().publicKey);
    const wrong = pair.slice();
    wrong[40] = wrong[40]! ^ 1;
    expect(() => SolanaSigner.fromSecret(JSON.stringify([...wrong]))).toThrow(/public half/);
    expect(() => SolanaSigner.fromSecret('[1,2,3]')).toThrow(/64 or 32 bytes/);
  });

  it('never shows the secret', () => {
    const signer = rfcSigner();
    const shown = JSON.stringify(signer) + inspect(signer, { showHidden: true, depth: 5 }) + String(Object.keys(signer));
    expect(shown).not.toContain(RFC_SECRET);
    expect(shown).not.toContain(base58Encode(hex(RFC_SECRET)));
    expect(JSON.parse(JSON.stringify(signer))).toEqual({ publicKey: signer.publicKey });
  });

  it('reads the key from an environment variable only when set', () => {
    expect(() => SolanaSigner.fromEnv('TICKWIRE_TEST_MISSING_KEY')).toThrow(/dedicated wallet/);
    process.env.TICKWIRE_TEST_KEY = base58Encode(hex(RFC_SECRET));
    try {
      expect(SolanaSigner.fromEnv('TICKWIRE_TEST_KEY').publicKey).toBe(rfcSigner().publicKey);
    } finally {
      delete process.env.TICKWIRE_TEST_KEY;
    }
  });
});

describe('tokens', () => {
  it('converts amounts without float drift', () => {
    expect(toRaw(1.5, 6)).toBe(1_500_000n);
    expect(toRaw(0.1 + 0.2, 9)).toBe(300_000_000n);
    expect(toRaw(12345.678901, 6)).toBe(12_345_678_901n);
    expect(fromRaw(1_500_000n, 6)).toBe(1.5);
    expect(fromRaw('-2500000000', 9)).toBe(-2.5);
    expect(() => toRaw(-1, 6)).toThrow();
  });

  it('names tokens by listed symbol or mint, never by an unknown ticker', () => {
    const book = new TokenBook({ MYTOKEN: 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn' });
    expect(book.mint('usdc')).toBe(USDC_MINT);
    expect(book.mint(SOL_MINT)).toBe(SOL_MINT);
    expect(book.symbol(USDC_MINT)).toBe('USDC');
    expect(book.symbol('7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU')).toBe('SPL-7XKXTG2C');
    expect(() => book.mint('PEPE')).toThrow(/never picks a token by its ticker/);
    expect(() => new TokenBook({ USDC: SOL_MINT })).toThrow(/already/);
    expect(() => new TokenBook({ X: 'not-a-mint' })).toThrow(/not a Solana mint/);
  });
});

describe('v0 transactions', () => {
  const payer = base58Encode(hex(RFC_PUBLIC));
  const blockhash = base58Encode(new Uint8Array(32).fill(7));
  const table = base58Encode(new Uint8Array(32).fill(9));
  const inTable = [base58Encode(new Uint8Array(32).fill(3)), base58Encode(new Uint8Array(32).fill(4))];
  const program = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';

  it('compiles, loads table accounts, and decodes back', () => {
    const message = compileV0Message(
      payer,
      [
        computeUnitLimitInstruction(150_000),
        computeUnitPriceInstruction(2_000n),
        {
          programId: program,
          accounts: [
            { pubkey: payer, isSigner: true, isWritable: true },
            { pubkey: inTable[0]!, isSigner: false, isWritable: true },
            { pubkey: inTable[1]!, isSigner: false, isWritable: false },
            { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
          ],
          data: Uint8Array.of(1, 2, 3),
        },
        memoInstruction('tickwire:tw-1'),
      ],
      blockhash,
      { [table]: [base58Encode(new Uint8Array(32).fill(1)), ...inTable] },
    );
    const tx = decodeTransaction(unsignedTransaction(message));
    expect(tx.version).toBe(0);
    expect(tx.header).toEqual({ requiredSignatures: 1, readonlySigned: 0, readonlyUnsigned: 4 });
    expect(tx.accountKeys[0]).toBe(payer);
    expect(tx.accountKeys).not.toContain(inTable[0]);
    expect(tx.lookups).toEqual([{ table, writable: [1], readonly: [2] }]);
    expect(tx.recentBlockhash).toBe(blockhash);
    expect(tx.signatures).toEqual([new Uint8Array(64)]);
    expect(topLevelPrograms(tx)).toEqual(['ComputeBudget111111111111111111111111111111', program, MEMO_PROGRAM]);
    // Table accounts come after the static keys: writable first, then read-only.
    expect(tx.instructions[2]!.accounts).toEqual([0, tx.accountKeys.length, tx.accountKeys.length + 1, tx.accountKeys.indexOf(TOKEN_PROGRAM)]);
    expect(Buffer.from(tx.instructions[3]!.data).toString()).toBe('tickwire:tw-1');
    expect(computeBudget(tx)).toEqual({ unitLimit: 150_000, unitPrice: 2_000n, priorityFeeLamports: 300n });
  });

  it('rejects truncated or malformed bytes', () => {
    expect(() => decodeTransaction(Uint8Array.of(1, 2, 3))).toThrow();
    expect(() => decodeTransaction('')).toThrow();
  });
});
