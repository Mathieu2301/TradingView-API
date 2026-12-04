import { describe, expect, it } from 'vitest';
import {
  associatedTokenAddress,
  base58Encode,
  createBroker,
  decodeTransaction,
  GENESIS_HASHES,
  guard,
  OrderRefusedError,
  SolanaBroker,
  SolanaLiveBroker,
  SolanaSigner,
  SOL_MINT,
  SWAP_PROGRAMS,
  USDC_MINT,
  verifySignature,
  type FetchLike,
  type GuardEvent,
  type GuardOptions,
} from '../../src/index.js';
import { MEMO_PROGRAM } from '../../src/solana/compile.js';
import { ASSOCIATED_TOKEN_PROGRAM, TOKEN_PROGRAM } from '../../src/solana/keys.js';
import { computeBudget } from '../../src/solana/tx.js';
import { instantClock } from '../helpers.js';

const SIGNER = SolanaSigner.fromSecret(base58Encode(Uint8Array.from(Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex'))));
const OWNER = SIGNER.publicKey;
const USDC_ATA = associatedTokenAddress(OWNER, USDC_MINT);
const WSOL_ATA = associatedTokenAddress(OWNER, SOL_MINT);
const JUP = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
const TABLE = base58Encode(new Uint8Array(32).fill(9));
const POOLS = [base58Encode(new Uint8Array(32).fill(3)), base58Encode(new Uint8Array(32).fill(4))];
const BLOCKHASH = base58Encode(new Uint8Array(32).fill(7));
const RPC = 'https://rpc.example.com/';

const b64 = (bytes: Uint8Array | number[]) => Buffer.from(Uint8Array.from(bytes)).toString('base64');
const acct = (pubkey: string, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });

/** Token account data: amount (u64) at byte 64. */
function tokenData(amount: bigint): [string, string] {
  const data = Buffer.alloc(165);
  data.writeBigUInt64LE(amount, 64);
  return [data.toString('base64'), 'base64'];
}

function unitPriceIx(micro: bigint) {
  const d = Buffer.alloc(9);
  d[0] = 3;
  d.writeBigUInt64LE(micro, 1);
  return { programId: 'ComputeBudget111111111111111111111111111111', accounts: [], data: d.toString('base64') };
}

/** `/swap/v2/build` answer: 10 USDC to 0.0666 SOL through one Jupiter route. */
function build(overrides: Record<string, unknown> = {}) {
  return {
    inputMint: USDC_MINT,
    outputMint: SOL_MINT,
    inAmount: '10000000',
    outAmount: '66600000',
    otherAmountThreshold: '66267000',
    swapMode: 'ExactIn',
    slippageBps: 50,
    priceImpactPct: '0.0001',
    routePlan: [{ swapInfo: { label: 'Pool', inputMint: USDC_MINT, outputMint: SOL_MINT } }],
    computeBudgetInstructions: [unitPriceIx(50_000n)],
    setupInstructions: [
      {
        programId: ASSOCIATED_TOKEN_PROGRAM,
        accounts: [acct(OWNER, true, true), acct(WSOL_ATA, false, true), acct(OWNER), acct(SOL_MINT), acct('11111111111111111111111111111111'), acct(TOKEN_PROGRAM)],
        data: b64([1]),
      },
    ],
    swapInstruction: {
      programId: JUP,
      accounts: [acct(TOKEN_PROGRAM), acct(OWNER, true, false), acct(USDC_ATA, false, true), acct(WSOL_ATA, false, true), acct(POOLS[0]!, false, true), acct(POOLS[1]!)],
      data: b64([0xe5, 0x17, 1, 2, 3]),
    },
    cleanupInstruction: { programId: TOKEN_PROGRAM, accounts: [acct(WSOL_ATA, false, true), acct(OWNER, false, true), acct(OWNER, true)], data: b64([9]) },
    otherInstructions: [],
    addressesByLookupTableAddress: { [TABLE]: POOLS },
    ...overrides,
  };
}

interface World {
  build?: Record<string, unknown>;
  genesis?: string;
  /** Second simulation: lamports and USDC after the swap. */
  after?: { lamports: number; usdc: bigint };
  simErr?: unknown;
  prices?: Record<string, number>;
  /** Live: transaction answered by getTransaction once confirmed. */
  landed?: unknown;
}

function world(w: World = {}) {
  const calls: { method: string; params: unknown[] }[] = [];
  let sent: string | undefined;
  const lamports = 1_000_000_000;
  const rpc: Record<string, (p: unknown[]) => unknown> = {
    getGenesisHash: () => w.genesis ?? GENESIS_HASHES['mainnet-beta'],
    getAccountInfo: (p) => ({ value: { owner: TOKEN_PROGRAM, data: { parsed: { type: 'mint', info: { decimals: p[0] === SOL_MINT ? 9 : 6 } } } } }),
    getMultipleAccounts: () => ({ value: [{ lamports, owner: '11111111111111111111111111111111', data: ['', 'base64'] }, { lamports: 2_039_280, owner: TOKEN_PROGRAM, data: tokenData(50_000_000n) }, { lamports, owner: '11111111111111111111111111111111', data: ['', 'base64'] }] }),
    getLatestBlockhash: () => ({ value: { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000 } }),
    simulateTransaction: (p) => {
      const cfg = p[1] as { accounts?: unknown };
      if (w.simErr) return { value: { err: w.simErr, logs: ['Program log: slippage exceeded'] } };
      if (!cfg.accounts) return { value: { err: null, logs: [], unitsConsumed: 100_000 } };
      const after = w.after ?? { lamports: lamports + 66_600_000 - 5_000 - 1_000, usdc: 40_000_000n };
      const owner = { lamports: after.lamports, owner: '11111111111111111111111111111111', data: ['', 'base64'] };
      return { value: { err: null, logs: [], unitsConsumed: 101_000, accounts: [owner, { lamports: 2_039_280, owner: TOKEN_PROGRAM, data: tokenData(after.usdc) }, owner] } };
    },
    getBalance: () => ({ value: lamports }),
    getTokenAccountsByOwner: (p) =>
      ({ value: (p[1] as { programId: string }).programId === TOKEN_PROGRAM ? [{ pubkey: USDC_ATA, account: { data: { parsed: { info: { mint: USDC_MINT, tokenAmount: { amount: '50000000', decimals: 6 } } } } } }] : [] }),
    getSignaturesForAddress: () => [],
    sendTransaction: (p) => {
      sent = p[0] as string;
      return base58Encode(decodeTransaction(sent).signatures[0]!);
    },
    getSignatureStatuses: () => ({ value: [sent ? { slot: 5, confirmations: null, err: null, confirmationStatus: 'confirmed' } : null] }),
    getBlockHeight: () => 900,
    getTransaction: () => w.landed ?? null,
  };
  const fetch: FetchLike = async (url, init) => {
    if (url.startsWith('https://api.jup.ag')) {
      calls.push({ method: new URL(url).pathname, params: [Object.fromEntries(new URL(url).searchParams)] });
      if (url.includes('/swap/v2/build')) return new Response(JSON.stringify(w.build ?? build({ slippageBps: Number(new URL(url).searchParams.get('slippageBps')) })));
      if (url.includes('/price/v3')) {
        const p = w.prices ?? { [SOL_MINT]: 150, [USDC_MINT]: 1 };
        return new Response(JSON.stringify(Object.fromEntries(Object.entries(p).map(([m, usdPrice]) => [m, { usdPrice, decimals: 6 }]))));
      }
      throw new Error(`unexpected ${url}`);
    }
    const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
    calls.push({ method, params });
    const handler = rpc[method];
    if (!handler) throw new Error(`unexpected RPC ${method}`);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: handler(params) }));
  };
  const options = { fetch, rpcUrl: RPC, clock: instantClock(), rateLimit: { capacity: 100, refillPerSecond: 100 }, jupiter: { rateLimit: { capacity: 100, refillPerSecond: 100 } } };
  return { fetch, calls, options, methods: () => calls.map((c) => c.method) };
}

const limits = (extra: Partial<GuardOptions> = {}): GuardOptions => ({
  instruments: ['SOL/USDC'],
  allowedMints: [SOL_MINT, USDC_MINT],
  maxOrderNotional: 20,
  maxOrderSize: 0.5,
  dailyLossLimit: 20,
  maxPriorityFeeLamports: 1_000,
  stateDir: false,
  ...extra,
});

describe('solana broker (unsigned)', () => {
  it('builds, checks and simulates a swap, and hands it back unsigned', async () => {
    const w = world();
    const broker = new SolanaBroker({ ...w.options, address: OWNER });
    expect(broker.environment).toBe('unsigned');
    const events: GuardEvent[] = [];
    const result = await guard(broker, limits({ onEvent: (e) => events.push(e) })).placeOrder({ instrument: 'SOL/USDC', side: 'buy', notional: 10, clientOrderId: 'tw-test-1', slippageBps: 30 });
    expect(result.status).toBe('placed');
    const order = result.status === 'placed' ? result.order : undefined;
    expect(order).toMatchObject({ broker: 'solana', status: 'pending', side: 'buy', notional: 10, clientOrderId: 'tw-test-1' });
    expect(order!.transaction).toMatchObject({ network: 'solana', inAmount: '10000000', expectedOut: '66600000', minOut: '66267000', lastValidBlockHeight: 1_000, unitsConsumed: 101_000 });
    // Nothing is ever sent by the unsigned broker.
    expect(w.methods()).not.toContain('sendTransaction');
    const build = w.calls.find((c) => c.method === '/swap/v2/build')!.params[0] as Record<string, string>;
    expect(build).toMatchObject({ inputMint: USDC_MINT, outputMint: SOL_MINT, amount: '10000000', taker: OWNER, slippageBps: '30' });

    const tx = decodeTransaction(order!.transaction!.unsigned);
    expect(tx.signatures).toEqual([new Uint8Array(64)]);
    expect(tx.accountKeys[0]).toBe(OWNER);
    expect(tx.header.requiredSignatures).toBe(1);
    expect(tx.recentBlockhash).toBe(BLOCKHASH);
    expect(tx.lookups).toHaveLength(1);
    for (const ix of tx.instructions) expect(SWAP_PROGRAMS).toContain(tx.accountKeys[ix.programIdIndex]);
    const memo = tx.instructions.find((ix) => tx.accountKeys[ix.programIdIndex] === MEMO_PROGRAM)!;
    expect(Buffer.from(memo.data).toString()).toBe('tickwire:tw-test-1');
    // Compute limit sized from the first simulation (100 000 units × 1.2 + 1 000); fee capped at 1 000 lamports.
    const budget = computeBudget(tx);
    expect(budget.unitLimit).toBe(121_000);
    expect(budget.priorityFeeLamports).toBeLessThanOrEqual(1_000n);
    expect(order!.transaction!.priorityFeeLamports).toBe(Number(budget.priorityFeeLamports));
    expect(events.map((e) => e.action)).toEqual(['placed']);

    // Same client id again: the same order, no second build.
    const again = await broker.getOrder({ clientOrderId: 'tw-test-1' });
    expect(again?.transaction?.unsigned).toBe(order!.transaction!.unsigned);
    expect((await broker.listOrders()).map((o) => o.clientOrderId)).toEqual(['tw-test-1']);
    expect(await broker.cancelAll()).toBe(1);
    expect((await broker.getOrder({ clientOrderId: 'tw-test-1' }))?.status).toBe('canceled');
  });

  it('keeps the dry run local', async () => {
    const w = world();
    const result = await guard(new SolanaBroker({ ...w.options, address: OWNER }), limits({ dryRun: true })).placeOrder({ instrument: 'SOL/USDC', side: 'buy', notional: 10 });
    expect(result.status).toBe('dry_run');
    expect(w.methods().filter((m) => m === 'simulateTransaction')).toHaveLength(2);
  });

  it('values the wallet with Jupiter prices', async () => {
    const w = world();
    const broker = new SolanaBroker({ ...w.options, address: OWNER });
    const account = await broker.getAccount();
    expect(account).toMatchObject({ broker: 'solana', paper: false, currency: 'USD', equity: 1 * 150 + 50, cash: 50 });
    expect(await broker.getPositions()).toEqual([expect.objectContaining({ size: 1, marketValue: 150 })]);
    expect(await broker.quote('SOL/USDC')).toEqual({ bid: 150, ask: 150 });
  });

  it('takes market swaps only, buys by notional and sells by size', () => {
    const broker = new SolanaBroker({ ...world().options, address: OWNER });
    expect(() => broker.normalize({ instrument: 'SOL/USDC', side: 'buy', size: 1, limitPrice: 100 })).toThrow(/market swaps only/);
    expect(() => broker.normalize({ instrument: 'SOL/USDC', side: 'buy', size: 1 })).toThrow(/give notional/);
    expect(() => broker.normalize({ instrument: 'SOL/USDC', side: 'sell', notional: 1 })).toThrow(/give size/);
    expect(() => broker.normalize({ instrument: 'PEPE/USDC', side: 'sell', size: 1 })).toThrow(/ticker/);
    expect(broker.normalize({ instrument: 'SOL/USDC', side: 'sell', size: 1 }).swap).toEqual({ inputMint: SOL_MINT, outputMint: USDC_MINT });
  });
});

describe('guard on chain', () => {
  const refusal = async (w: ReturnType<typeof world>, extra: Partial<GuardOptions>, request: Record<string, unknown> = {}) => {
    const events: GuardEvent[] = [];
    const g = guard(new SolanaBroker({ ...w.options, address: OWNER }), limits({ ...extra, onEvent: (e) => events.push(e) }));
    const error = await g.placeOrder({ instrument: 'SOL/USDC', side: 'buy', notional: 10, ...request }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OrderRefusedError);
    expect(events.at(-1)).toMatchObject({ action: 'refused', reason: (error as OrderRefusedError).reason });
    expect(w.methods()).not.toContain('sendTransaction');
    return error as OrderRefusedError;
  };

  it('needs allowedMints, and live: true for the hot wallet', () => {
    const w = world();
    expect(() => guard(new SolanaBroker({ ...w.options, address: OWNER }), limits({ allowedMints: [] }))).toThrow(/allowedMints/);
    const live = new SolanaLiveBroker({ ...w.options, signer: SIGNER });
    expect(() => guard(live, limits())).toThrow(/live: true/);
    expect(() => guard(live, limits({ live: true, dailyLossLimit: undefined }))).toThrow(/dailyLossLimit/);
    expect(guard(live, limits({ live: true })).broker).toBe(live);
    expect(() => guard(live, limits({ live: true, maxSlippageBps: -1 }))).toThrow(/maxSlippageBps/);
    expect(() => guard(live, limits({ live: true, allowedMints: ['USDC'] }))).toThrow(/mint addresses/);
  });

  it('refuses a token outside the allowed mints', async () => {
    expect((await refusal(world(), { allowedMints: [SOL_MINT] })).reason).toBe('mint');
  });

  it('refuses slippage over the cap', async () => {
    const e = await refusal(world(), { maxSlippageBps: 20 }, { slippageBps: 30 });
    expect(e.reason).toBe('slippage');
  });

  it('refuses a route priced far from the reference', async () => {
    expect((await refusal(world({ build: build({ outAmount: '60000000', otherAmountThreshold: '59700000' }) }), {})).reason).toBe('price_impact');
    expect((await refusal(world({ build: build({ priceImpactPct: '0.05' }) }), {})).reason).toBe('price_impact');
  });

  it('refuses a transaction calling an unknown program', async () => {
    const w = world({ build: build({ otherInstructions: [{ programId: POOLS[0], accounts: [], data: b64([1]) }] }) });
    expect((await refusal(w, {})).reason).toBe('transaction');
  });

  it('refuses a route that does not match the request', async () => {
    expect((await refusal(world({ build: build({ outputMint: USDC_MINT }) }), {})).reason).toBe('transaction');
    expect((await refusal(world({ build: build({ inAmount: '10000001' }) }), {})).reason).toBe('transaction');
    expect((await refusal(world({ build: build({ slippageBps: 80 }) }), {})).reason).toBe('slippage');
  });

  it('refuses a failed simulation or a balance change beyond the route', async () => {
    const failed = await refusal(world({ simErr: { InstructionError: [3, { Custom: 6001 }] } }), {});
    expect(failed.reason).toBe('simulation');
    expect(failed.message).toContain('slippage exceeded');
    expect((await refusal(world({ after: { lamports: 1_000_000_000 + 66_600_000, usdc: 30_000_000n } }), {})).reason).toBe('simulation');
    expect((await refusal(world({ after: { lamports: 1_000_000_000 + 1_000_000, usdc: 40_000_000n } }), {})).reason).toBe('simulation');
  });

  it('refuses to swap through an RPC on another cluster', async () => {
    expect((await refusal(world({ genesis: GENESIS_HASHES.devnet }), {})).reason).toBe('transaction');
  });
});

describe('solana-live', () => {
  it('signs, simulates with the signature, sends once and reads the fill', async () => {
    const landed = {
      blockTime: 1_765_000_000,
      transaction: { signatures: ['sig'], message: { accountKeys: [{ pubkey: OWNER, signer: true }, { pubkey: USDC_ATA, signer: false }] } },
      meta: {
        err: null,
        fee: 6_000,
        preBalances: [1_000_000_000, 2_039_280],
        postBalances: [1_000_000_000 + 66_600_000 - 6_000, 2_039_280],
        preTokenBalances: [{ accountIndex: 1, mint: USDC_MINT, owner: OWNER, uiTokenAmount: { amount: '50000000', decimals: 6 } }],
        postTokenBalances: [{ accountIndex: 1, mint: USDC_MINT, owner: OWNER, uiTokenAmount: { amount: '40000000', decimals: 6 } }],
      },
    };
    const w = world({ landed });
    const broker = createBroker('solana-live', { ...w.options, signer: SIGNER });
    expect(broker).toBeInstanceOf(SolanaLiveBroker);
    expect(broker.host).toBe('api.jup.ag');
    const result = await guard(broker, limits({ live: true })).placeOrder({ instrument: 'SOL/USDC', side: 'buy', notional: 10, clientOrderId: 'tw-live-1' });
    expect(result.status).toBe('placed');
    const order = result.status === 'placed' ? result.order : undefined;
    expect(order).toMatchObject({ broker: 'solana-live', status: 'filled', filledSize: 0.0666 });
    expect(order!.avgFillPrice).toBeCloseTo(10 / 0.0666, 6);
    expect(order!.fills![0]).toMatchObject({ provider: 'solana-live', side: 'buy', fee: 0.000006, feeAsset: 'SOL' });

    const sims = w.calls.filter((c) => c.method === 'simulateTransaction');
    expect((sims[1]!.params[1] as { sigVerify: boolean }).sigVerify).toBe(true);
    const sent = w.calls.filter((c) => c.method === 'sendTransaction');
    expect(sent).toHaveLength(1);
    expect(sims[1]!.params[0]).toBe(sent[0]!.params[0]);
    const tx = decodeTransaction(sent[0]!.params[0] as string);
    expect(verifySignature(OWNER, tx.message, tx.signatures[0]!)).toBe(true);
    expect(order!.id).toBe(base58Encode(tx.signatures[0]!));
  });

  it('dry run signs and simulates but never sends', async () => {
    const w = world();
    const result = await guard(new SolanaLiveBroker({ ...w.options, signer: SIGNER }), limits({ live: true, dryRun: true })).placeOrder({ instrument: 'SOL/USDC', side: 'buy', notional: 10 });
    expect(result.status).toBe('dry_run');
    const sims = w.calls.filter((c) => c.method === 'simulateTransaction');
    expect((sims[1]!.params[1] as { sigVerify: boolean }).sigVerify).toBe(true);
    expect(w.methods()).not.toContain('sendTransaction');
  });

  it('reads its key from SOLANA_HOT_WALLET_KEY and never shows it', () => {
    const w = world();
    expect(() => new SolanaLiveBroker(w.options)).toThrow(/SOLANA_HOT_WALLET_KEY/);
    const broker = new SolanaLiveBroker({ ...w.options, signer: SIGNER });
    expect(broker.publicKey).toBe(OWNER);
    expect(JSON.stringify(Object.entries(broker))).not.toContain('9d61b19d');
  });
});
