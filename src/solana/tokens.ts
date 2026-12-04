import { InvalidArgumentError, ProviderError } from '../core/errors.js';
import { isRecord } from '../core/util.js';
import { isAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from './keys.js';
import type { SolanaRpc } from './rpc.js';

export interface SolanaToken {
  symbol: string;
  mint: string;
  decimals: number;
}

/** Native SOL, as Jupiter and the token programs name it (wrapped SOL mint). */
export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

/**
 * A few well-known mainnet mints, checked against the chain and Jupiter's verified list on 2026-12-04. Any other
 * token is named by its mint: tickers are not unique on Solana (anyone can mint a token called USDC).
 */
export const SOLANA_TOKENS: readonly SolanaToken[] = [
  { symbol: 'SOL', mint: SOL_MINT, decimals: 9 },
  { symbol: 'USDC', mint: USDC_MINT, decimals: 6 },
  { symbol: 'USDT', mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
  { symbol: 'PYUSD', mint: '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', decimals: 6 },
  { symbol: 'JITOSOL', mint: 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', decimals: 9 },
  { symbol: 'MSOL', mint: 'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So', decimals: 9 },
  { symbol: 'BSOL', mint: 'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1', decimals: 9 },
  { symbol: 'JUP', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', decimals: 6 },
  { symbol: 'BONK', mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', decimals: 5 },
  { symbol: 'WIF', mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', decimals: 6 },
];

/** Quote currencies by priority when a swap becomes a fill: the asset that ranks first is the quote. */
export const SOLANA_QUOTES: readonly string[] = ['USDC', 'USDT', 'PYUSD', 'SOL'];

const SYMBOL = /^[A-Z0-9.\-_]{1,20}$/;

/**
 * Symbols and mints of the tokens an agent works with: the built-in list plus the trader's own `tokens`
 * (`{ SYMBOL: mint }`). A symbol must be listed to be used: a token is never picked by its ticker on the market.
 * Unlisted mints read from the chain are named `SPL-` and the start of their mint.
 */
export class TokenBook {
  private readonly bySymbol = new Map<string, string>();
  private readonly byMint = new Map<string, string>();
  private readonly infoByMint = new Map<string, { decimals: number; program: string }>();

  constructor(tokens: Record<string, string> = {}) {
    for (const t of SOLANA_TOKENS) this.add(t.symbol, t.mint);
    for (const [symbol, mint] of Object.entries(tokens)) {
      if (!isAddress(mint)) throw new InvalidArgumentError(`tokens.${symbol}: ${mint} is not a Solana mint address`);
      const s = symbol.trim().toUpperCase();
      if (!SYMBOL.test(s)) throw new InvalidArgumentError(`tokens: "${symbol}" is not a valid symbol (letters, digits, . - _)`);
      const known = SOLANA_TOKENS.find((t) => t.symbol === s);
      if (known && known.mint !== mint) throw new InvalidArgumentError(`tokens.${s}: ${s} is already ${known.mint}; give the other token another name`);
      this.add(s, mint);
    }
  }

  private add(symbol: string, mint: string): void {
    this.bySymbol.set(symbol, mint);
    this.byMint.set(mint, symbol);
  }

  /** Mint of a listed symbol (any case), or the mint itself when given one. */
  mint(symbolOrMint: string): string {
    const s = symbolOrMint.trim();
    const upper = s.toUpperCase();
    const found = this.bySymbol.get(upper);
    if (found) return found;
    if (isAddress(s)) return s;
    throw new InvalidArgumentError(`Unknown Solana token "${symbolOrMint}": pass its mint address, or name it with tokens: { ${upper}: '<mint>' }. TickWire never picks a token by its ticker: many tokens share one.`);
  }

  /** Symbol of a mint: listed name, or `SPL-` and the mint's first 8 characters. */
  symbol(mint: string): string {
    return this.byMint.get(mint) ?? `SPL-${mint.slice(0, 8).toUpperCase()}`;
  }

  known(mint: string): boolean {
    return this.byMint.has(mint);
  }

  /** Decimals and token program of a mint, read once from the chain (the program owns the mint account). */
  async mintInfo(mint: string, rpc: SolanaRpc): Promise<{ decimals: number; program: string }> {
    const cached = this.infoByMint.get(mint);
    if (cached) return cached;
    const info = await rpc.accountInfo(mint);
    const data = isRecord(info) ? info.data : undefined;
    const parsed = isRecord(data) && isRecord(data.parsed) ? data.parsed : undefined;
    const decimals = parsed && parsed.type === 'mint' && isRecord(parsed.info) ? parsed.info.decimals : undefined;
    const program = isRecord(info) ? info.owner : undefined;
    if (typeof decimals !== 'number' || (program !== TOKEN_PROGRAM && program !== TOKEN_2022_PROGRAM)) throw new ProviderError(`solana: ${mint} is not a token mint`, { provider: 'solana' });
    const result = { decimals, program };
    this.infoByMint.set(mint, result);
    return result;
  }

}

/** Raw integer amount of `value` units with `decimals` (no floating-point rounding past the token's precision). */
export function toRaw(value: number, decimals: number): bigint {
  if (!(Number.isFinite(value) && value >= 0)) throw new InvalidArgumentError(`Invalid amount ${value}`);
  const [whole, frac = ''] = value.toFixed(Math.min(decimals, 20)).split('.');
  return BigInt(whole!) * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
}

/** `raw` / 10^decimals as a number. */
export function fromRaw(raw: bigint | string | number, decimals: number): number {
  const r = BigInt(raw);
  const neg = r < 0n;
  const abs = neg ? -r : r;
  const base = 10n ** BigInt(decimals);
  const value = Number(abs / base) + Number(abs % base) / Number(base);
  return neg ? -value : value;
}
