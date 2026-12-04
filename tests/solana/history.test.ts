import { describe, expect, it } from 'vitest';
import { importFills, ownerChanges, roundTrips, SolanaRpc, solanaFills, SOL_MINT, swapFill, swapLegs, TokenBook, USDC_MINT } from '../../src/index.js';
import type { FetchLike } from '../../src/index.js';

const OWNER = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const OTHER = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1';
const JITOSOL = 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn';
const T0 = 1_764_000_000;

interface Row {
  index: number;
  mint: string;
  owner: string;
  amount: bigint;
  decimals: number;
}

const rows = (list: Row[]) => list.map((r) => ({ accountIndex: r.index, mint: r.mint, owner: r.owner, uiTokenAmount: { amount: String(r.amount), decimals: r.decimals } }));

/** A jsonParsed `getTransaction` answer: index 0 is the owner (fee payer). */
function tx(opts: { sig: string; time?: number; fee?: number; lamports: [number, number][]; pre: Row[]; post: Row[]; err?: unknown; payer?: string }) {
  return {
    blockTime: opts.time ?? T0,
    transaction: {
      signatures: [opts.sig],
      message: { accountKeys: opts.lamports.map((_, i) => ({ pubkey: i === 0 ? (opts.payer ?? OWNER) : i === 1 && opts.payer ? OWNER : `acct${i}`, signer: i === 0, writable: true })) },
    },
    meta: {
      err: opts.err ?? null,
      fee: opts.fee ?? 5_000,
      preBalances: opts.lamports.map((l) => l[0]),
      postBalances: opts.lamports.map((l) => l[1]),
      preTokenBalances: rows(opts.pre),
      postTokenBalances: rows(opts.post),
    },
  };
}

// Bought 0.2 SOL for 30 USDC, wrapped SOL account opened and closed in the same transaction.
const BUY = tx({
  sig: 'buySig',
  lamports: [
    [1_000_000_000, 1_000_000_000 + 200_000_000 - 5_000 - 1_000],
    [0, 0],
  ],
  pre: [{ index: 1, mint: USDC_MINT, owner: OWNER, amount: 100_000_000n, decimals: 6 }],
  post: [{ index: 1, mint: USDC_MINT, owner: OWNER, amount: 70_000_000n, decimals: 6 }],
});

// Sold 0.1 SOL for 16 USDC; the USDC account is opened here (2 039 280 lamports of rent, refundable).
const SELL = tx({
  sig: 'sellSig',
  time: T0 + 3_600,
  lamports: [
    [1_200_000_000, 1_200_000_000 - 100_000_000 - 5_000 - 2_039_280],
    [0, 2_039_280],
  ],
  pre: [],
  post: [{ index: 1, mint: USDC_MINT, owner: OWNER, amount: 16_000_000n, decimals: 6 }],
});

// Token for token: 10 USDC to JitoSOL, with a 0.001 SOL tip.
const TOKENS = tx({
  sig: 'tokSig',
  time: T0 + 7_200,
  lamports: [
    [500_000_000, 500_000_000 - 5_000 - 1_000_000],
    [2_039_280, 2_039_280],
    [2_039_280, 2_039_280],
  ],
  pre: [
    { index: 1, mint: USDC_MINT, owner: OWNER, amount: 50_000_000n, decimals: 6 },
    { index: 2, mint: JITOSOL, owner: OWNER, amount: 0n, decimals: 9 },
  ],
  post: [
    { index: 1, mint: USDC_MINT, owner: OWNER, amount: 40_000_000n, decimals: 6 },
    { index: 2, mint: JITOSOL, owner: OWNER, amount: 55_000_000n, decimals: 9 },
  ],
});

// A plain transfer out: one asset only.
const TRANSFER = tx({ sig: 'xferSig', lamports: [[1_000_000_000, 900_000_000 - 5_000], [0, 100_000_000]], pre: [], post: [] });

describe('ownerChanges and swapLegs', () => {
  it('folds wrapped SOL, the fee and rent deposits into the SOL leg', () => {
    const buy = ownerChanges(BUY, OWNER)!;
    expect(buy.feeLamports).toBe(5_000n);
    expect(buy.deltas.get(SOL_MINT)).toEqual({ raw: 199_999_000n, decimals: 9 });
    expect(buy.deltas.get(USDC_MINT)).toEqual({ raw: -30_000_000n, decimals: 6 });
    const sell = ownerChanges(SELL, OWNER)!;
    expect(sell.deltas.get(SOL_MINT)!.raw).toBe(-100_000_000n);
    expect(sell.deltas.get(USDC_MINT)!.raw).toBe(16_000_000n);
  });

  it('reads token-for-token swaps, with a small SOL change as a tip', () => {
    const legs = swapLegs(ownerChanges(TOKENS, OWNER)!)!;
    expect(legs.spent).toEqual({ mint: USDC_MINT, raw: 10_000_000n, decimals: 6 });
    expect(legs.received).toEqual({ mint: JITOSOL, raw: 55_000_000n, decimals: 9 });
    expect(legs.extraLamports).toBe(1_000_000n);
  });

  it('leaves out transfers, failed and foreign transactions', () => {
    expect(swapLegs(ownerChanges(TRANSFER, OWNER)!)).toBeUndefined();
    expect(ownerChanges({ ...BUY, meta: { ...BUY.meta, err: { InstructionError: [0, 'Custom'] } } }, OWNER)).toBeUndefined();
    expect(ownerChanges(BUY, OTHER)).toBeUndefined();
    expect(ownerChanges(null, OWNER)).toBeUndefined();
  });

  it('counts no fee when someone else paid it', () => {
    const relayed = tx({ sig: 'r', payer: OTHER, lamports: [[1, 1], [10_000_000, 10_000_000]], pre: [{ index: 2, mint: USDC_MINT, owner: OWNER, amount: 5n, decimals: 6 }], post: [{ index: 2, mint: USDC_MINT, owner: OWNER, amount: 9n, decimals: 6 }] });
    const changes = ownerChanges(relayed, OWNER)!;
    expect(changes.feeLamports).toBe(0n);
    expect(changes.deltas.has(SOL_MINT)).toBe(false);
  });
});

describe('swapFill', () => {
  const book = new TokenBook();

  it('orients on the quote currency', () => {
    const buy = ownerChanges(BUY, OWNER)!;
    const fill = swapFill(buy, swapLegs(buy)!, { book })!;
    expect(fill).toMatchObject({ provider: 'solana', side: 'buy', size: 0.199999, fee: 0.000005, feeAsset: 'SOL', id: 'buySig', time: T0 * 1000 });
    expect(fill.instrument.symbol).toBe('SOL/USDC');
    expect(fill.instrument.native).toBe(`${SOL_MINT}/${USDC_MINT}`);
    expect(fill.price).toBeCloseTo(30 / 0.199999, 6);
    const tok = ownerChanges(TOKENS, OWNER)!;
    const f2 = swapFill(tok, swapLegs(tok)!, { book })!;
    expect(f2).toMatchObject({ side: 'buy', size: 0.055, fee: 0.001005 });
    expect(f2.instrument.symbol).toBe('JITOSOL/USDC');
  });

  it('keeps only the given pairs', () => {
    const sell = ownerChanges(SELL, OWNER)!;
    expect(swapFill(sell, swapLegs(sell)!, { book, instruments: [{ ...BUY_INST }] })).toMatchObject({ side: 'sell', size: 0.1, price: 160 });
    expect(swapFill(sell, swapLegs(sell)!, { book, instruments: [{ ...BUY_INST, symbol: 'JITOSOL/USDC', base: 'JITOSOL' }] })).toBeUndefined();
  });
});

const BUY_INST = { symbol: 'SOL/USDC', base: 'SOL', quote: 'USDC', assetClass: 'crypto' as const };

/** JSON-RPC stub answering by method. */
function rpcFetch(handlers: Record<string, (params: unknown[]) => unknown>) {
  const methods: string[] = [];
  const fetch: FetchLike = async (_url, init) => {
    const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
    methods.push(method);
    const handler = handlers[method];
    if (!handler) throw new Error(`unexpected RPC ${method}`);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: handler(params) }));
  };
  return { fetch, methods };
}

describe('solanaFills', () => {
  const byId: Record<string, unknown> = { buySig: BUY, sellSig: SELL, tokSig: TOKENS, xferSig: TRANSFER };
  const sigs = [
    { signature: 'tokSig', slot: 3, blockTime: T0 + 7_200, err: null },
    { signature: 'failed', slot: 3, blockTime: T0 + 7_100, err: { InstructionError: [0, 'x'] } },
    { signature: 'sellSig', slot: 2, blockTime: T0 + 3_600, err: null },
    { signature: 'xferSig', slot: 2, blockTime: T0 + 10, err: null },
    { signature: 'buySig', slot: 1, blockTime: T0, err: null },
  ];
  const stub = () =>
    rpcFetch({
      getSignaturesForAddress: () => sigs,
      getTransaction: (p) => byId[p[0] as string] ?? null,
    });

  it('imports the swaps of a wallet, oldest first, and feeds roundTrips', async () => {
    const { fetch, methods } = stub();
    const fills = await solanaFills({ address: OWNER, fetch, rateLimit: { capacity: 100, refillPerSecond: 100 } });
    expect(fills.map((f) => f.id)).toEqual(['buySig', 'sellSig', 'tokSig']);
    expect(methods.filter((m) => m === 'getTransaction')).toHaveLength(4);
    const trips = roundTrips(fills.filter((f) => f.instrument.symbol === 'SOL/USDC'));
    // Fees in SOL come off the position: 0.199999 - 0.000005 bought, 0.1 + 0.000005 sold.
    expect(trips.trips).toHaveLength(0);
    expect(trips.open).toHaveLength(1);
    expect(trips.open[0]!.size).toBeCloseTo(0.099989, 9);
  });

  it('filters by time and through importFills', async () => {
    const { fetch } = stub();
    const fills = await importFills('solana', { address: OWNER, from: (T0 + 60) * 1000, rpc: new SolanaRpc({ fetch, rateLimit: { capacity: 100, refillPerSecond: 100 } }) } as never);
    expect(fills.map((f) => f.id)).toEqual(['sellSig', 'tokSig']);
  });

  it('needs a valid wallet address', async () => {
    await expect(solanaFills({ address: 'nope' })).rejects.toThrow(/not a Solana address/);
  });
});
