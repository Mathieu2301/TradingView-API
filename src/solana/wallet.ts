import { walletAddress } from './history.js';
import { JupiterClient, type JupiterOptions } from './jupiter.js';
import { SolanaRpc, type SolanaRpcOptions } from './rpc.js';
import { fromRaw, SOL_MINT, TokenBook } from './tokens.js';

/** Stablecoins counted as cash. */
const CASH = new Set(['USDC', 'USDT', 'PYUSD']);

export interface WalletToken {
  mint: string;
  /** Listed symbol, your own name for it, or `SPL-` and the mint's first 8 characters. */
  symbol: string;
  /** Amount in token units (SOL: native and wrapped together). */
  amount: number;
  decimals: number;
  /** Token program (Token or Token-2022); undefined for native SOL. */
  program?: string;
  /** Jupiter's USD price, when it prices the token reliably. */
  usdPrice?: number;
  usdValue?: number;
}

export interface WalletBalances {
  address: string;
  /** Tokens held, largest USD value first (unpriced last). Empty token accounts are left out. */
  tokens: WalletToken[];
  /** Total value of the priced tokens, in USD. */
  usdValue: number;
  /** USDC, USDT and PYUSD, in USD. */
  cash: number;
  /** Symbols Jupiter could not price (left out of `usdValue`). */
  unpriced: string[];
}

export interface WalletOptions extends SolanaRpcOptions {
  /** The wallet's public address (default `$SOLANA_WALLET_ADDRESS`). Public data only: no key needed. */
  address?: string;
  /** Your names for tokens outside the built-in list: `{ SYMBOL: mint }`. */
  tokens?: Record<string, string>;
  /** Value the tokens in USD with Jupiter's Price API (default true). */
  prices?: boolean;
  jupiter?: JupiterClient | Omit<JupiterOptions, 'tokens'>;
  rpc?: SolanaRpc;
  book?: TokenBook;
}

/**
 * The SOL and SPL token balances of a wallet, from public chain data (`getBalance`, `getTokenAccountsByOwner`),
 * valued in USD with Jupiter's prices.
 */
export async function solanaBalances(options: WalletOptions = {}): Promise<WalletBalances> {
  const address = walletAddress(options.address);
  const rpc = options.rpc ?? new SolanaRpc(options);
  const book = options.book ?? new TokenBook(options.tokens);
  const [lamports, accounts] = await Promise.all([rpc.balance(address), rpc.tokenAccounts(address)]);
  const byMint = new Map<string, { raw: bigint; decimals: number; program?: string }>();
  byMint.set(SOL_MINT, { raw: BigInt(lamports), decimals: 9 });
  for (const a of accounts) {
    const row = byMint.get(a.mint);
    if (row) row.raw += BigInt(a.amount);
    else byMint.set(a.mint, { raw: BigInt(a.amount), decimals: a.decimals, program: a.program });
  }
  const held = [...byMint].filter(([, r]) => r.raw > 0n);
  let prices = new Map<string, number>();
  if (options.prices !== false && held.length) {
    const jupiter = options.jupiter instanceof JupiterClient ? options.jupiter : new JupiterClient({ ...options.jupiter, ...(options.fetch ? { fetch: options.fetch } : {}) });
    prices = await jupiter.prices(held.map(([mint]) => mint));
  }
  const tokens: WalletToken[] = held.map(([mint, r]) => {
    const amount = fromRaw(r.raw, r.decimals);
    const usdPrice = prices.get(mint);
    return {
      mint,
      symbol: book.symbol(mint),
      amount,
      decimals: r.decimals,
      ...(r.program ? { program: r.program } : {}),
      ...(usdPrice !== undefined ? { usdPrice, usdValue: amount * usdPrice } : {}),
    };
  });
  tokens.sort((a, b) => (b.usdValue ?? -1) - (a.usdValue ?? -1) || a.symbol.localeCompare(b.symbol));
  const priced = tokens.filter((t) => t.usdValue !== undefined);
  return {
    address,
    tokens,
    usdValue: priced.reduce((s, t) => s + t.usdValue!, 0),
    cash: priced.filter((t) => CASH.has(t.symbol)).reduce((s, t) => s + t.usdValue!, 0),
    unpriced: tokens.filter((t) => t.usdValue === undefined).map((t) => t.symbol),
  };
}
