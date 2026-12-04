import { InvalidArgumentError } from '../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { Instrument } from '../core/types.js';
import { isRecord } from '../core/util.js';
import type { Fill, FillQuery } from '../history/fill.js';
import { resolveTime } from '../series/time.js';
import { isAddress } from './keys.js';
import { SolanaRpc, type SignatureInfo, type SolanaRpcOptions } from './rpc.js';
import { fromRaw, SOL_MINT, SOLANA_QUOTES, TokenBook } from './tokens.js';

const ID = 'solana';
/** A SOL change left over next to a token-for-token swap is a tip or a fee when it is this small (lamports). */
const SOL_NOISE = 10_000_000n;

/** What one transaction changed for an owner, per mint (SOL and wrapped SOL together, rent deposits left out). */
export interface OwnerChanges {
  signature: string;
  time: number;
  /** Network fee in lamports, when the owner paid it. */
  feeLamports: bigint;
  /** Raw amount change per mint (`SOL_MINT` for SOL), zero changes left out. */
  deltas: Map<string, { raw: bigint; decimals: number }>;
}

interface TokenBalanceRow {
  accountIndex: number;
  mint: string;
  owner?: string;
  amount: bigint;
  decimals: number;
}

function tokenRows(list: unknown): TokenBalanceRow[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((r) => {
    if (!isRecord(r) || typeof r.accountIndex !== 'number' || typeof r.mint !== 'string' || !isRecord(r.uiTokenAmount)) return [];
    const a = r.uiTokenAmount;
    if (typeof a.amount !== 'string' || typeof a.decimals !== 'number') return [];
    return [{ accountIndex: r.accountIndex, mint: r.mint, ...(typeof r.owner === 'string' ? { owner: r.owner } : {}), amount: BigInt(a.amount), decimals: a.decimals }];
  });
}

function accountKeys(tx: Record<string, unknown>): { pubkey: string; signer: boolean }[] {
  const message = isRecord(tx.transaction) && isRecord(tx.transaction.message) ? tx.transaction.message : undefined;
  if (!message || !Array.isArray(message.accountKeys)) return [];
  return message.accountKeys.map((k) => (isRecord(k) ? { pubkey: String(k.pubkey), signer: k.signer === true } : { pubkey: String(k), signer: false }));
}

const lamports = (list: unknown, i: number): bigint => (Array.isArray(list) && typeof list[i] === 'number' ? BigInt(list[i]) : 0n);

/** Token balance changes of the owner's accounts, and the rent deposits paid or refunded for them. */
function tokenChanges(meta: Record<string, unknown>, owner: string): { deltas: Map<string, { raw: bigint; decimals: number }>; rent: bigint } {
  const pre = tokenRows(meta.preTokenBalances).filter((r) => r.owner === owner);
  const post = tokenRows(meta.postTokenBalances).filter((r) => r.owner === owner);
  const deltas = new Map<string, { raw: bigint; decimals: number }>();
  const add = (mint: string, raw: bigint, decimals: number) => {
    const d = deltas.get(mint);
    deltas.set(mint, { raw: (d?.raw ?? 0n) + raw, decimals });
  };
  let rent = 0n;
  const preIdx = new Set(pre.map((r) => r.accountIndex));
  const postIdx = new Set(post.map((r) => r.accountIndex));
  for (const r of pre) add(r.mint, -r.amount, r.decimals);
  for (const r of post) add(r.mint, r.amount, r.decimals);
  // A token account opened in this transaction locked its rent deposit; one closed gave it back.
  const deposit = (r: TokenBalanceRow, list: unknown) => lamports(list, r.accountIndex) - (r.mint === SOL_MINT ? r.amount : 0n);
  for (const r of post) if (!preIdx.has(r.accountIndex)) rent += deposit(r, meta.postBalances);
  for (const r of pre) if (!postIdx.has(r.accountIndex)) rent -= deposit(r, meta.preBalances);
  return { deltas, rent };
}

function signatureOf(tx: Record<string, unknown>): string {
  const list = isRecord(tx.transaction) && Array.isArray(tx.transaction.signatures) ? tx.transaction.signatures : [];
  return String(list[0] ?? '');
}

/** The owner's balance changes in a jsonParsed `getTransaction` result; undefined for a failed or foreign transaction. */
export function ownerChanges(tx: unknown, owner: string): OwnerChanges | undefined {
  if (!isRecord(tx) || !isRecord(tx.meta) || tx.meta.err !== null || typeof tx.blockTime !== 'number') return undefined;
  const meta = tx.meta;
  const keys = accountKeys(tx);
  const i = keys.findIndex((k) => k.pubkey === owner);
  if (i < 0) return undefined;
  const payer = i === 0 && keys[0]!.signer;
  const feeLamports = payer && typeof meta.fee === 'number' ? BigInt(meta.fee) : 0n;
  const { deltas, rent } = tokenChanges(meta, owner);
  // SOL: the owner's lamports, plus wrapped SOL, without the fee and the token accounts' rent deposits.
  const wrapped = deltas.get(SOL_MINT)?.raw ?? 0n;
  const sol = lamports(meta.postBalances, i) - lamports(meta.preBalances, i) + feeLamports + wrapped + (payer ? rent : 0n);
  deltas.set(SOL_MINT, { raw: sol, decimals: 9 });
  for (const [mint, d] of deltas) if (d.raw === 0n) deltas.delete(mint);
  return { signature: signatureOf(tx), time: tx.blockTime * 1000, feeLamports, deltas };
}

export interface SwapLegs {
  spent: { mint: string; raw: bigint; decimals: number };
  received: { mint: string; raw: bigint; decimals: number };
  /** Lamports paid on top of the network fee (a tip), counted in the fee. */
  extraLamports: bigint;
}

/** The two legs of a swap: one asset out, one asset in. Undefined when the changes are not a swap (a transfer, a deposit). */
export function swapLegs(changes: OwnerChanges): SwapLegs | undefined {
  const entries = [...changes.deltas.entries()].map(([mint, d]) => ({ mint, ...d }));
  let extraLamports = 0n;
  let legs = entries;
  const tokens = entries.filter((e) => e.mint !== SOL_MINT);
  const sol = entries.find((e) => e.mint === SOL_MINT);
  if (tokens.length === 2 && sol) {
    // Token for token: a small SOL change next to it is a tip or a leftover deposit, not a leg.
    if (sol.raw > 0n || -sol.raw > SOL_NOISE) return undefined;
    extraLamports = -sol.raw;
    legs = tokens;
  }
  if (legs.length !== 2) return undefined;
  const spent = legs.find((e) => e.raw < 0n);
  const received = legs.find((e) => e.raw > 0n);
  if (!spent || !received) return undefined;
  return { spent: { ...spent, raw: -spent.raw }, received, extraLamports };
}

export interface SolanaFillOptions {
  book: TokenBook;
  /** Pairs to keep, each swap oriented on the pair it matches. Default: every swap. */
  instruments?: Instrument[];
  /** Quote currencies by priority (default USDC, USDT, PYUSD, SOL). */
  quoteAssets?: readonly string[];
}

/** A swap as a fill: size in base units, price in quote per base, network fee (and tip) in SOL. */
export function swapFill(changes: OwnerChanges, legs: SwapLegs, options: SolanaFillOptions): Fill | undefined {
  const { book } = options;
  const a = { ...legs.spent, symbol: book.symbol(legs.spent.mint) };
  const b = { ...legs.received, symbol: book.symbol(legs.received.mint) };
  let base: typeof a;
  let quote: typeof a;
  if (options.instruments) {
    const inst = options.instruments.find((i) => (i.base === b.symbol && i.quote === a.symbol) || (i.base === a.symbol && i.quote === b.symbol));
    if (!inst) return undefined;
    [base, quote] = inst.base === b.symbol ? [b, a] : [a, b];
  } else {
    const quotes = (options.quoteAssets ?? SOLANA_QUOTES).map((q) => q.toUpperCase());
    const rank = (s: string) => (quotes.includes(s) ? quotes.indexOf(s) : Infinity);
    [base, quote] = rank(a.symbol) <= rank(b.symbol) ? [b, a] : [a, b];
  }
  const size = fromRaw(base.raw, base.decimals);
  const quoteAmount = fromRaw(quote.raw, quote.decimals);
  return {
    provider: ID,
    instrument: toInstrument(`${base.symbol}/${quote.symbol}`, { assetClass: 'crypto', native: `${base.mint}/${quote.mint}` }),
    time: changes.time,
    side: base === b ? 'buy' : 'sell',
    price: size > 0 ? quoteAmount / size : 0,
    size,
    fee: fromRaw(changes.feeLamports + legs.extraLamports, 9),
    feeAsset: 'SOL',
    id: changes.signature,
    orderId: changes.signature,
    liquidity: 'taker',
  };
}

export interface SolanaFillsOptions extends FillQuery, SolanaRpcOptions {
  /** The wallet's public address (default `$SOLANA_WALLET_ADDRESS`). Only public data is read: no key needed. */
  address?: string;
  /** Your names for tokens outside the built-in list: `{ SYMBOL: mint }`. */
  tokens?: Record<string, string>;
  instruments?: InstrumentLike[];
  quoteAssets?: string[];
  /** Stop after this many transactions read (default 5 000), newest first. */
  maxTransactions?: number;
  rpc?: SolanaRpc;
}

export function walletAddress(address: string | undefined): string {
  const a = address ?? (typeof process !== 'undefined' ? process.env.SOLANA_WALLET_ADDRESS : undefined);
  if (!a) throw new InvalidArgumentError('solana: pass the wallet address (address, --address or SOLANA_WALLET_ADDRESS)');
  if (!isAddress(a)) throw new InvalidArgumentError(`solana: ${a} is not a Solana address`);
  return a;
}

/**
 * The swaps of a Solana wallet, from public chain data (`getSignaturesForAddress`, then `getTransaction`), as
 * fills: every successful transaction where the wallet gave one asset and received another (Jupiter or any DEX,
 * liquid staking deposits too). Transfers and failed transactions are left out.
 */
export async function solanaFills(options: SolanaFillsOptions = {}): Promise<Fill[]> {
  const owner = walletAddress(options.address);
  const rpc = options.rpc ?? new SolanaRpc(options);
  const now = Date.now();
  const from = options.from === undefined ? 0 : resolveTime(options.from, now);
  const to = options.to === undefined ? now : resolveTime(options.to, now);
  const scan: Scan = { owner, rpc, from, to, max: options.maxTransactions ?? 5000, read: 0, fills: [], fillOptions: fillOptionsOf(options) };
  let before: string | undefined;
  for (;;) {
    const page = await rpc.signatures(owner, { limit: 1000, ...(before ? { before } : {}) });
    if (!page.length) break;
    before = page[page.length - 1]!.signature;
    const oldest = await scanPage(scan, page);
    options.onPage?.({ fills: scan.fills.length, total: scan.read });
    if (page.length < 1000 || oldest < from || scan.read >= scan.max) break;
  }
  return scan.fills.sort((a, b) => a.time - b.time || (a.id ?? '').localeCompare(b.id ?? ''));
}

interface Scan {
  owner: string;
  rpc: SolanaRpc;
  from: number;
  to: number;
  max: number;
  read: number;
  fills: Fill[];
  fillOptions: SolanaFillOptions;
}

function fillOptionsOf(options: SolanaFillsOptions): SolanaFillOptions {
  const instruments = options.instruments?.map((i) => toInstrument(i, { assetClass: 'crypto' }));
  return { book: new TokenBook(options.tokens), ...(instruments ? { instruments } : {}), ...(options.quoteAssets ? { quoteAssets: options.quoteAssets } : {}) };
}

/** Read the swaps of one page of signatures; returns the page's oldest time. */
async function scanPage(scan: Scan, page: SignatureInfo[]): Promise<number> {
  let oldest = Infinity;
  for (const s of page) {
    const t = (s.blockTime ?? 0) * 1000;
    oldest = Math.min(oldest, t);
    if (s.err !== null || t < scan.from || t > scan.to || scan.read >= scan.max) continue;
    scan.read++;
    const changes = ownerChanges(await scan.rpc.transaction(s.signature), scan.owner);
    const legs = changes && swapLegs(changes);
    const fill = legs && swapFill(changes, legs, scan.fillOptions);
    if (fill) scan.fills.push(fill);
  }
  return oldest;
}
