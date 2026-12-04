import { systemClock, type Clock } from '../core/clock.js';
import { ProviderError, RateLimitError } from '../core/errors.js';
import { HttpClient, retryAfterMs, type FetchLike } from '../core/http.js';
import { RateLimiter, type RateLimitOptions } from '../core/rate-limiter.js';
import { isRecord } from '../core/util.js';
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from './keys.js';

/** Public endpoints of the Solana Foundation: fine for an agent's own light use, rate limited, not for production. */
export const SOLANA_CLUSTERS = {
  'mainnet-beta': 'https://api.mainnet.solana.com',
  devnet: 'https://api.devnet.solana.com',
  testnet: 'https://api.testnet.solana.com',
} as const;
export type SolanaCluster = keyof typeof SOLANA_CLUSTERS;
/** Public endpoints, rate limited harder by default (the old mainnet-beta name still answers). */
const PUBLIC_RPC = new Set<string>([...Object.values(SOLANA_CLUSTERS), 'https://api.mainnet-beta.solana.com']);

/** Genesis hash of each cluster: how TickWire checks which network an RPC URL serves. */
export const GENESIS_HASHES: Record<SolanaCluster, string> = {
  'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  testnet: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY',
};

export interface SolanaRpcOptions {
  /** JSON-RPC URL. Default `$SOLANA_RPC_URL`, else the public mainnet endpoint. A provider URL may carry its key: it is never logged. */
  rpcUrl?: string;
  fetch?: FetchLike;
  clock?: Clock;
  /** Default: 3 requests per second on the public endpoints (their limit is 40 per 10 s per method), 10 otherwise. */
  rateLimit?: RateLimitOptions;
  timeoutMs?: number;
  retries?: number;
  /** Default `confirmed`. */
  commitment?: 'processed' | 'confirmed' | 'finalized';
}

/** A token account as `getTokenAccountsByOwner` reports it (jsonParsed). */
export interface TokenAccount {
  address: string;
  mint: string;
  /** Raw amount (integer, as a string). */
  amount: string;
  decimals: number;
  /** Token program that owns the account (Token or Token-2022). */
  program: string;
}

export interface SimulationResult {
  err: unknown;
  logs: string[];
  unitsConsumed?: number;
  /** Accounts asked for with `accounts`, after the simulated transaction (base64 data), `null` when absent. */
  accounts?: (RawAccount | null)[];
}

/** A row of `getSignaturesForAddress`; `memo` holds the transaction's memos (`[len] text; …`). */
export interface SignatureInfo {
  signature: string;
  slot: number;
  blockTime: number | null;
  err: unknown;
  memo?: string | null;
}

/** An account as `getMultipleAccounts` (base64) or a simulation returns it. */
export interface RawAccount {
  lamports: number;
  owner: string;
  data: [string, string];
}

export interface SignatureStatus {
  slot: number;
  confirmationStatus?: 'processed' | 'confirmed' | 'finalized';
  err: unknown;
}

const ID = 'solana';

function rpcEnv(): string | undefined {
  return typeof process !== 'undefined' ? process.env.SOLANA_RPC_URL : undefined;
}

/** Small Solana JSON-RPC client on the shared HTTP client: rate limit, retries, typed errors. */
export class SolanaRpc {
  readonly url: string;
  readonly commitment: 'processed' | 'confirmed' | 'finalized';
  private readonly http: HttpClient;
  private id = 0;
  private genesis?: Promise<string>;

  constructor(options: SolanaRpcOptions = {}) {
    this.url = options.rpcUrl ?? rpcEnv() ?? SOLANA_CLUSTERS['mainnet-beta'];
    this.commitment = options.commitment ?? 'confirmed';
    const isPublic = PUBLIC_RPC.has(this.url.replace(/\/$/, ''));
    const clock = options.clock ?? systemClock;
    this.http = new HttpClient({
      provider: ID,
      baseUrl: this.url,
      clock,
      limiter: new RateLimiter(options.rateLimit ?? (isPublic ? { capacity: 3, refillPerSecond: 3 } : { capacity: 10, refillPerSecond: 10 }), clock),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.retries !== undefined ? { retries: options.retries } : {}),
      headers: { 'content-type': 'application/json' },
      mapError: (status, _body, headers) => {
        if (status === 429) {
          const after = retryAfterMs(headers);
          return new RateLimitError(`${ID}: rate limited by the RPC endpoint (HTTP 429)`, { provider: ID, ...(after !== undefined ? { retryAfterMs: after } : {}) });
        }
        return new ProviderError(`${ID}: RPC endpoint answered HTTP ${status}`, { provider: ID, status });
      },
    });
  }

  /** One JSON-RPC call. `retries: 0` for calls that must not be repeated blindly. */
  async call<T>(method: string, params: unknown[] = [], options: { retries?: number; signal?: AbortSignal } = {}): Promise<T> {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params });
    const { data } = await this.http.send<unknown>(this.url, {
      method: 'POST',
      body,
      ...(options.retries !== undefined ? { retries: options.retries } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!isRecord(data)) throw new ProviderError(`${ID}: ${method}: unexpected answer`, { provider: ID });
    if (isRecord(data.error)) {
      const code = data.error.code;
      const message = typeof data.error.message === 'string' ? data.error.message : 'error';
      throw new ProviderError(`${ID}: ${method}: ${message}`, { provider: ID, ...(code !== undefined ? { code: String(code) } : {}) });
    }
    return data.result as T;
  }

  /** The cluster this endpoint serves, from its genesis hash (`undefined` for an unknown network). */
  async cluster(): Promise<SolanaCluster | undefined> {
    this.genesis ??= this.call<string>('getGenesisHash');
    const hash = await this.genesis;
    return (Object.keys(GENESIS_HASHES) as SolanaCluster[]).find((c) => GENESIS_HASHES[c] === hash);
  }

  /** Balance in lamports. */
  async balance(address: string): Promise<number> {
    const r = await this.call<{ value: number }>('getBalance', [address, { commitment: this.commitment }]);
    return r.value;
  }

  /** Every token account of an owner, under the Token and Token-2022 programs. */
  async tokenAccounts(owner: string): Promise<TokenAccount[]> {
    const out: TokenAccount[] = [];
    for (const program of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
      const r = await this.call<{ value: unknown[] }>('getTokenAccountsByOwner', [owner, { programId: program }, { encoding: 'jsonParsed', commitment: this.commitment }]);
      for (const row of r.value ?? []) {
        const acc = parseTokenAccount(row, program);
        if (acc) out.push(acc);
      }
    }
    return out;
  }

  /** Signatures of transactions touching an address, newest first (at most 1 000 per call). */
  async signatures(address: string, options: { before?: string; until?: string; limit?: number } = {}): Promise<SignatureInfo[]> {
    return this.call('getSignaturesForAddress', [address, { limit: options.limit ?? 1000, commitment: this.commitment, ...(options.before ? { before: options.before } : {}), ...(options.until ? { until: options.until } : {}) }]);
  }

  /** A confirmed transaction, jsonParsed, or null when the node does not know it (yet). */
  async transaction(signature: string): Promise<unknown> {
    return this.call('getTransaction', [signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: this.commitment }]);
  }

  /** Several accounts at once (base64 data), `null` for an account that does not exist. */
  async accounts(addresses: string[]): Promise<(RawAccount | null)[]> {
    const r = await this.call<{ value: (RawAccount | null)[] }>('getMultipleAccounts', [addresses, { encoding: 'base64', commitment: this.commitment }]);
    return r.value;
  }

  async accountInfo(address: string): Promise<unknown> {
    const r = await this.call<{ value: unknown }>('getAccountInfo', [address, { encoding: 'jsonParsed', commitment: this.commitment }]);
    return r.value;
  }

  /**
   * Simulate a base64 transaction. Unsigned transactions need `sigVerify: false`; `replaceRecentBlockhash` lets an
   * old transaction run on the latest blockhash. `accounts` returns those accounts as they would be afterwards.
   */
  async simulate(transaction: string, options: { sigVerify: boolean; replaceRecentBlockhash?: boolean; accounts?: string[] }): Promise<SimulationResult> {
    const r = await this.call<{ value: SimulationResult }>('simulateTransaction', [
      transaction,
      {
        encoding: 'base64',
        commitment: this.commitment,
        sigVerify: options.sigVerify,
        replaceRecentBlockhash: options.replaceRecentBlockhash ?? false,
        ...(options.accounts?.length ? { accounts: { addresses: options.accounts, encoding: 'base64' } } : {}),
      },
    ]);
    return { ...r.value, logs: r.value.logs ?? [] };
  }

  /**
   * Send a signed base64 transaction; returns its signature. Sending the same signed bytes again is harmless (same
   * signature, executed at most once), so a lost answer can be retried with the same bytes.
   */
  async send(transaction: string): Promise<string> {
    return this.call<string>('sendTransaction', [transaction, { encoding: 'base64', preflightCommitment: this.commitment, maxRetries: 0 }], { retries: 0 });
  }

  async signatureStatuses(signatures: string[]): Promise<(SignatureStatus | null)[]> {
    const r = await this.call<{ value: (SignatureStatus | null)[] }>('getSignatureStatuses', [signatures, { searchTransactionHistory: true }]);
    return r.value;
  }

  async blockHeight(): Promise<number> {
    return this.call<number>('getBlockHeight', [{ commitment: this.commitment }]);
  }

  async latestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    const r = await this.call<{ value: { blockhash: string; lastValidBlockHeight: number } }>('getLatestBlockhash', [{ commitment: this.commitment }]);
    return r.value;
  }
}

/** Raw amount held by a token account (Token or Token-2022 layout: u64 at byte 64), 0 when the account is absent. */
export function tokenAmount(account: RawAccount | null | undefined): bigint {
  if (!account) return 0n;
  const bytes = Buffer.from(account.data[0], 'base64');
  return bytes.length >= 72 ? bytes.readBigUInt64LE(64) : 0n;
}

/** A jsonParsed token account (`{ pubkey, account: { data: { parsed: { info } } } }`), or undefined. */
export function parseTokenAccount(row: unknown, program: string): TokenAccount | undefined {
  if (!isRecord(row) || typeof row.pubkey !== 'string' || !isRecord(row.account)) return undefined;
  const data = row.account.data;
  const info = isRecord(data) && isRecord(data.parsed) && isRecord(data.parsed.info) ? data.parsed.info : undefined;
  const amount = info && isRecord(info.tokenAmount) ? info.tokenAmount : undefined;
  if (!info || !amount || typeof info.mint !== 'string' || typeof amount.amount !== 'string' || typeof amount.decimals !== 'number') return undefined;
  return { address: row.pubkey, mint: info.mint, amount: amount.amount, decimals: amount.decimals, program };
}
