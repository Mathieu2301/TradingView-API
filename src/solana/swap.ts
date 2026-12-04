import { OrderRefusedError, ProviderError } from '../core/errors.js';
import { compileV0Message, computeUnitLimitInstruction, computeUnitPriceInstruction, MEMO_PROGRAM, memoInstruction, unsignedTransaction, type InstructionInput } from './compile.js';
import type { JupiterBuild, JupiterClient, JupiterInstruction } from './jupiter.js';
import { JUPITER_PROGRAM } from './jupiter.js';
import { ASSOCIATED_TOKEN_PROGRAM, associatedTokenAddress, COMPUTE_BUDGET_PROGRAM, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, type SolanaSigner } from './keys.js';
import { tokenAmount, type RawAccount, type SolanaRpc } from './rpc.js';
import { fromRaw, SOL_MINT, type TokenBook } from './tokens.js';
import { decodeTransaction, encodeTransaction, topLevelPrograms, transactionId } from './tx.js';

const MAX_UNITS = 1_400_000;
/** Most a transaction may be on the wire. */
const MAX_TX_BYTES = 1232;
/** Lamports a swap may spend on top of its input: base fee, and rent of token accounts it opens (refundable). */
const SOL_ALLOWANCE = 5_000n + 3_000_000n;
/** The only programs a TickWire swap transaction may call at its top level. */
export const SWAP_PROGRAMS: readonly string[] = [COMPUTE_BUDGET_PROGRAM, SYSTEM_PROGRAM, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, JUPITER_PROGRAM, MEMO_PROGRAM];

export interface SwapRequest {
  owner: string;
  inputMint: string;
  outputMint: string;
  /** Raw amount of the input token spent (exact in). */
  amount: bigint;
  slippageBps: number;
  maxPriorityFeeLamports: number;
  maxPriceImpactBps: number;
  /** Written into the transaction as a memo (`tickwire:<id>`), to find the swap later. */
  clientOrderId: string;
}

export interface SwapContext {
  rpc: SolanaRpc;
  jupiter: JupiterClient;
  book: TokenBook;
  provider: string;
  /** Signs the transaction (`solana-live`); without it the transaction stays unsigned. */
  signer?: SolanaSigner;
}

/** A swap transaction, built and simulated, ready to sign (or signed). */
export interface SwapPlan {
  /** Base64 wire transaction: unsigned (empty signature) or signed. */
  wire: string;
  /** Transaction signature, when signed. */
  signature?: string;
  build: JupiterBuild;
  lastValidBlockHeight: number;
  priorityFeeLamports: bigint;
  unitsConsumed: number;
  bytes: number;
}

function refuse(ctx: SwapContext, reason: ConstructorParameters<typeof OrderRefusedError>[1]['reason'], message: string): never {
  throw new OrderRefusedError(`${ctx.provider}: ${message}`, { provider: ctx.provider, reason });
}

function toInput(i: JupiterInstruction): InstructionInput {
  return { programId: i.programId, accounts: i.accounts, data: new Uint8Array(Buffer.from(i.data, 'base64')) };
}

/** The compute unit price Jupiter suggests (micro-lamports per unit), 0 when it sends none. */
export function suggestedUnitPrice(build: JupiterBuild): bigint {
  for (const ix of build.computeBudgetInstructions) {
    const data = Buffer.from(ix.data, 'base64');
    if (ix.programId === COMPUTE_BUDGET_PROGRAM && data[0] === 3 && data.length >= 9) return data.readBigUInt64LE(1);
  }
  return 0n;
}

/** The unit price, lowered so that price × limit stays within the trader's priority fee cap. */
export function cappedUnitPrice(suggested: bigint, unitLimit: number, maxFeeLamports: number): bigint {
  const cap = (BigInt(maxFeeLamports) * 1_000_000n) / BigInt(unitLimit);
  return suggested < cap ? suggested : cap;
}

/** Checks the route against the request: same mints and amount, slippage and price impact within the caps. */
export async function checkRoute(ctx: SwapContext, req: SwapRequest, build: JupiterBuild): Promise<void> {
  if (build.inputMint !== req.inputMint || build.outputMint !== req.outputMint) refuse(ctx, 'transaction', 'the route does not swap the requested tokens');
  if (BigInt(build.inAmount) !== req.amount) refuse(ctx, 'transaction', `the route spends ${build.inAmount}, not the requested ${req.amount}`);
  if (build.slippageBps > req.slippageBps) refuse(ctx, 'slippage', `the route allows ${build.slippageBps} bps of slippage, over ${req.slippageBps}`);
  const impact = Math.abs(Number(build.priceImpactPct)) * 10_000;
  if (!Number.isFinite(impact) || impact > req.maxPriceImpactBps) refuse(ctx, 'price_impact', `price impact ${impact.toFixed(1)} bps is over the limit of ${req.maxPriceImpactBps} bps`);
  // The route's own rate against Jupiter's reference prices: catches a bad route the impact figure would miss.
  const [inInfo, outInfo, prices] = await Promise.all([ctx.book.mintInfo(req.inputMint, ctx.rpc), ctx.book.mintInfo(req.outputMint, ctx.rpc), ctx.jupiter.prices([req.inputMint, req.outputMint])]);
  const pIn = prices.get(req.inputMint);
  const pOut = prices.get(req.outputMint);
  if (pIn === undefined || pOut === undefined) refuse(ctx, 'price_unknown', 'no reference price for one of the tokens: cannot check the route');
  const paid = fromRaw(build.inAmount, inInfo.decimals) * pIn;
  const got = fromRaw(build.outAmount, outInfo.decimals) * pOut;
  const gap = paid > 0 ? ((paid - got) / paid) * 10_000 : Infinity;
  if (gap > req.maxPriceImpactBps) refuse(ctx, 'price_impact', `the route returns ${gap.toFixed(1)} bps less than the reference price, over the limit of ${req.maxPriceImpactBps} bps`);
}

/** Only the owner signs, and only known programs are called at the top level. */
export function checkTransaction(ctx: SwapContext, owner: string, message: Uint8Array): void {
  const tx = decodeTransaction(unsignedTransaction(message));
  if (tx.header.requiredSignatures !== 1 || tx.accountKeys[0] !== owner) refuse(ctx, 'transaction', 'the transaction needs a signature other than the wallet');
  const unknown = topLevelPrograms(tx).filter((p) => !SWAP_PROGRAMS.includes(p));
  if (unknown.length) refuse(ctx, 'transaction', `the transaction calls an unexpected program: ${unknown.join(', ')}`);
}

interface Watched {
  addresses: string[];
  before: (RawAccount | null)[];
}

async function watchedAccounts(ctx: SwapContext, req: SwapRequest): Promise<Watched> {
  const ata = async (mint: string) => (mint === SOL_MINT ? undefined : associatedTokenAddress(req.owner, mint, (await ctx.book.mintInfo(mint, ctx.rpc)).program));
  const [inAta, outAta] = await Promise.all([ata(req.inputMint), ata(req.outputMint)]);
  const addresses = [req.owner, inAta ?? req.owner, outAta ?? req.owner];
  return { addresses, before: await ctx.rpc.accounts(addresses) };
}

/**
 * Balance changes of the simulation against the request: the wallet spends at most the input (plus fees and
 * refundable rent), receives at least the route's minimum, and nothing else leaves its SOL.
 */
export function checkBalances(ctx: SwapContext, req: SwapRequest, build: JupiterBuild, watched: Watched, after: (RawAccount | null)[] | undefined, priorityFee: bigint): void {
  if (!after || after.length !== 3) refuse(ctx, 'simulation', 'the simulation did not return the wallet balances');
  const lamports = (a: RawAccount | null | undefined) => BigInt(a?.lamports ?? 0);
  const solDelta = lamports(after[0]) - lamports(watched.before[0]);
  const allowance = SOL_ALLOWANCE + priorityFee;
  const minOut = BigInt(build.otherAmountThreshold);
  const solFloor = req.inputMint === SOL_MINT ? -(req.amount + allowance) : req.outputMint === SOL_MINT ? minOut - allowance : -allowance;
  if (solDelta < solFloor) refuse(ctx, 'simulation', `the simulated swap moves ${solDelta} lamports, beyond the expected ${solFloor}`);
  if (req.inputMint !== SOL_MINT) {
    const spent = tokenAmount(watched.before[1]) - tokenAmount(after[1]);
    if (spent > req.amount) refuse(ctx, 'simulation', `the simulated swap spends ${spent}, over the requested ${req.amount}`);
  }
  if (req.outputMint !== SOL_MINT) {
    const received = tokenAmount(after[2]) - tokenAmount(watched.before[2]);
    if (received < minOut) refuse(ctx, 'simulation', `the simulated swap receives ${received}, under the minimum ${minOut}`);
  }
}

function simulationError(ctx: SwapContext, err: unknown, logs: string[]): never {
  const tail = logs.slice(-3).join(' | ');
  refuse(ctx, 'simulation', `the simulation failed: ${JSON.stringify(err)}${tail ? ` (${tail})` : ''}`);
}

/**
 * Build a swap with Jupiter, compile it with TickWire's own compute limit, capped priority fee and memo, check it,
 * and simulate it twice (to size the compute budget, then to check the balances). Never sends anything.
 */
export async function planSwap(ctx: SwapContext, req: SwapRequest): Promise<SwapPlan> {
  const build = await ctx.jupiter.build({ inputMint: req.inputMint, outputMint: req.outputMint, amount: req.amount, taker: req.owner, slippageBps: req.slippageBps });
  await checkRoute(ctx, req, build);
  const suggested = suggestedUnitPrice(build);
  const body = [
    ...build.setupInstructions.map(toInput),
    toInput(build.swapInstruction),
    ...(build.cleanupInstruction ? [toInput(build.cleanupInstruction)] : []),
    ...build.otherInstructions.map(toInput),
    memoInstruction(`tickwire:${req.clientOrderId}`),
  ];
  const [watched, { blockhash, lastValidBlockHeight }] = await Promise.all([watchedAccounts(ctx, req), ctx.rpc.latestBlockhash()]);
  const compile = (limit: number) => {
    const price = cappedUnitPrice(suggested, limit, req.maxPriorityFeeLamports);
    const message = compileV0Message(req.owner, [computeUnitLimitInstruction(limit), computeUnitPriceInstruction(price), ...body], blockhash, build.addressesByLookupTableAddress);
    return { message, fee: (price * BigInt(limit) + 999_999n) / 1_000_000n };
  };
  const first = compile(MAX_UNITS);
  checkTransaction(ctx, req.owner, first.message);
  const sizing = await ctx.rpc.simulate(Buffer.from(unsignedTransaction(first.message)).toString('base64'), { sigVerify: false, replaceRecentBlockhash: true });
  if (sizing.err) simulationError(ctx, sizing.err, sizing.logs);
  const used = sizing.unitsConsumed ?? MAX_UNITS;
  const limit = Math.min(MAX_UNITS, Math.ceil(used * 1.2) + 1_000);
  const { message, fee } = compile(limit);
  const signature = ctx.signer ? ctx.signer.sign(message) : undefined;
  const raw = signature ? encodeTransaction([signature], message) : unsignedTransaction(message);
  if (raw.length > MAX_TX_BYTES) refuse(ctx, 'transaction', `the transaction is ${raw.length} bytes, over Solana's ${MAX_TX_BYTES}`);
  const wire = Buffer.from(raw).toString('base64');
  // Signed: simulate the exact bytes that will be sent, signature checked. Unsigned: same message, no signature.
  const check = await ctx.rpc.simulate(wire, { sigVerify: !!signature, accounts: watched.addresses });
  if (check.err) simulationError(ctx, check.err, check.logs);
  checkBalances(ctx, req, build, watched, check.accounts, fee);
  if (decodeTransaction(raw).recentBlockhash !== blockhash) throw new ProviderError(`${ctx.provider}: compiled blockhash mismatch`, { provider: ctx.provider });
  return {
    wire,
    ...(signature ? { signature: transactionId({ signatures: [signature] }) } : {}),
    build,
    lastValidBlockHeight,
    priorityFeeLamports: fee,
    unitsConsumed: check.unitsConsumed ?? used,
    bytes: raw.length,
  };
}
