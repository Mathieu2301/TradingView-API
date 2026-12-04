import { InvalidArgumentError } from '../core/errors.js';
import { instrument } from '../core/instrument.js';
import { JupiterProvider } from './jupiter.js';
import { SolanaRpc } from './rpc.js';
import { TokenBook } from './tokens.js';
import { solanaBalances } from './wallet.js';

type Values = Record<string, unknown>;
type Out = (value: unknown) => void;

export const SOLANA_HELP = `Solana (public chain data and Jupiter prices; no key to read):
  tickwire solana balances [--address <wallet>]        SOL and token balances, valued in USD
  tickwire solana quote <pair>                          Jupiter reference price, e.g. JITOSOL/USDC
  tickwire solana token <symbol|mint>                   mint, decimals and token program
  tickwire trades import solana [--address <wallet>] [--since 90d]   the wallet's swaps as fills
  tickwire order place solana <pair> buy --notional 10 [--slippage 30] [--submit]   unsigned transaction to sign
The wallet: --address or SOLANA_WALLET_ADDRESS. RPC: SOLANA_RPC_URL (default: the public mainnet endpoint, rate
limited). Tokens outside the built-in list (SOL, USDC, USDT, PYUSD, JITOSOL, MSOL, BSOL, JUP, BONK, WIF): by mint,
or named with --tokens NAME=<mint>,… or TICKWIRE_SOLANA_TOKENS. Never by ticker alone.
solana builds swaps for your own wallet to sign; solana-live signs with the hot wallet key in SOLANA_HOT_WALLET_KEY
(a dedicated wallet holding small funds). Both need "allowedMints" in the limits; solana-live also "live": true.
Swaps route through Jupiter (Metis), JUPITER_API_KEY optional.`;

/** `--tokens A=mint,B=mint` or `$TICKWIRE_SOLANA_TOKENS`, as `{ SYMBOL: mint }`. */
export function tokensOption(values: Values): Record<string, string> | undefined {
  const text = typeof values.tokens === 'string' ? values.tokens : process.env.TICKWIRE_SOLANA_TOKENS;
  if (!text) return undefined;
  const out: Record<string, string> = {};
  for (const part of text.split(',').map((p) => p.trim()).filter(Boolean)) {
    const [name, mint] = part.split('=').map((s) => s.trim());
    if (!name || !mint) throw new InvalidArgumentError(`--tokens: expected NAME=<mint>, got "${part}"`);
    out[name] = mint;
  }
  return out;
}

/** Wallet and token options shared by the Solana commands, the brokers and the import. */
export function solanaOptions(values: Values): { address?: string; tokens?: Record<string, string> } {
  const tokens = tokensOption(values);
  return { ...(typeof values.address === 'string' ? { address: values.address } : {}), ...(tokens ? { tokens } : {}) };
}

export async function solanaCommand(pos: string[], values: Values, out: Out): Promise<void> {
  const [, sub, arg] = pos;
  const options = solanaOptions(values);
  if (sub === 'balances') return out(await solanaBalances(options));
  if (sub === 'quote' && arg) return out(await new JupiterProvider(options).getQuote(instrument(arg, { assetClass: 'crypto' })));
  if (sub === 'token' && arg) {
    const book = new TokenBook(options.tokens);
    const mint = book.mint(arg);
    const info = await book.mintInfo(mint, new SolanaRpc());
    return out({ symbol: book.symbol(mint), mint, ...info, listed: book.known(mint) });
  }
  throw new InvalidArgumentError('usage: tickwire solana balances | quote <pair> | token <symbol|mint>');
}
