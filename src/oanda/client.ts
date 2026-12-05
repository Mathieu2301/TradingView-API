import { AuthenticationError, InvalidArgumentError, OrderRefusedError, ProviderError } from '../core/errors.js';
import type { HttpClient, HttpMethod, Query } from '../core/http.js';
import { isRecord } from '../core/util.js';
import { client, env, type ImportOptions } from '../history/import/common.js';

/** An OANDA v20 environment: `practice` (fxTrade Practice, play money) or `live` (fxTrade, real money). */
export type OandaEnvironment = 'practice' | 'live';

/** REST hosts of the v20 API. */
export const OANDA_HOSTS: Record<OandaEnvironment, string> = {
  practice: 'https://api-fxpractice.oanda.com',
  live: 'https://api-fxtrade.oanda.com',
};

/** Variables holding the personal access token and the account id, per environment. */
export const OANDA_ENV_VARS: Record<OandaEnvironment, { token: string; account: string }> = {
  practice: { token: 'OANDA_PRACTICE_TOKEN', account: 'OANDA_PRACTICE_ACCOUNT_ID' },
  live: { token: 'OANDA_LIVE_TOKEN', account: 'OANDA_LIVE_ACCOUNT_ID' },
};

/** v20 account ids look like `101-004-1234567-001`. */
const ACCOUNT_ID = /^\d{3}-\d{3}-\d+-\d{3}$/;


export interface OandaClientOptions extends Omit<ImportOptions, 'from' | 'to' | 'onPage'> {
  /** Default `practice`, or `$OANDA_ENVIRONMENT`. */
  environment?: OandaEnvironment;
  /** Personal access token (default `OANDA_PRACTICE_TOKEN` or `OANDA_LIVE_TOKEN`, by environment). */
  token?: string;
  /** v20 account id (default `OANDA_PRACTICE_ACCOUNT_ID` / `OANDA_LIVE_ACCOUNT_ID`, else the token's only account). */
  accountId?: string;
}

export interface OandaAccountRef {
  id: string;
  tags: string[];
}

/** `$OANDA_ENVIRONMENT`, or `practice`. */
export function defaultEnvironment(): OandaEnvironment {
  const value = env('OANDA_ENVIRONMENT')?.toLowerCase();
  if (value === undefined || value === '') return 'practice';
  if (value !== 'practice' && value !== 'live') throw new InvalidArgumentError(`OANDA_ENVIRONMENT must be practice or live, got ${value}`);
  return value;
}

/**
 * OANDA v20 REST client: bearer token, RFC 3339 times, the documented rate limit (120 requests per second per
 * token; tickwire stays well below), and the account the token may use.
 */
export class OandaClient {
  readonly environment: OandaEnvironment;
  readonly baseUrl: string;
  readonly provider: string;
  private readonly http: HttpClient;
  private readonly token: string | undefined;
  private readonly options: OandaClientOptions;
  private accountPromise: Promise<string> | undefined;

  constructor(provider: string, options: OandaClientOptions = {}) {
    this.provider = provider;
    this.options = options;
    this.environment = options.environment ?? defaultEnvironment();
    if (this.environment !== 'practice' && this.environment !== 'live') throw new InvalidArgumentError(`${provider}: environment must be practice or live`);
    this.baseUrl = options.baseUrl ?? OANDA_HOSTS[this.environment];
    this.token = options.token ?? env(OANDA_ENV_VARS[this.environment].token);
    this.http = client(provider, OANDA_HOSTS[this.environment], options, { capacity: 20, refillPerSecond: 20 });
  }

  get host(): string {
    return new URL(this.baseUrl).hostname;
  }

  private bearer(): string {
    if (!this.token) {
      const v = OANDA_ENV_VARS[this.environment].token;
      throw new AuthenticationError(
        `${this.provider}: missing token. Set ${v} or pass token (a personal access token of your OANDA ${this.environment === 'practice' ? 'fxTrade Practice' : 'live fxTrade'} account).`,
        { provider: this.provider },
      );
    }
    return this.token;
  }

  async call<T = unknown>(method: HttpMethod, path: string, init: { query?: Query; body?: unknown; retries?: number; signal?: AbortSignal } = {}): Promise<T> {
    const signal = init.signal ?? this.options.signal;
    const { data } = await this.http.send<T>(path, {
      method,
      headers: {
        authorization: `Bearer ${this.bearer()}`,
        'accept-datetime-format': 'RFC3339',
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(init.query ? { query: init.query } : {}),
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      ...(init.retries !== undefined ? { retries: init.retries } : {}),
      ...(signal ? { signal } : {}),
    });
    return data;
  }

  /** Follow a page URL returned by the API (`pages` of the transactions endpoint), on the same host only. */
  async page<T = unknown>(url: string, signal?: AbortSignal): Promise<T> {
    const u = new URL(url);
    if (u.hostname !== new URL(OANDA_HOSTS[this.environment]).hostname && u.hostname !== this.host) {
      throw new ProviderError(`${this.provider}: page on an unexpected host ${u.hostname}`, { provider: this.provider });
    }
    const query: Query = Object.fromEntries(u.searchParams.entries());
    return this.call<T>('GET', u.pathname, { query, ...(signal ? { signal } : {}) });
  }

  /** Accounts the token can use (`GET /v3/accounts`). */
  async accounts(): Promise<OandaAccountRef[]> {
    const body = await this.call<unknown>('GET', '/v3/accounts');
    const list = isRecord(body) && Array.isArray(body.accounts) ? body.accounts : undefined;
    if (!list) throw new ProviderError(`${this.provider}: unexpected accounts payload`, { provider: this.provider });
    return list.filter(isRecord).map((a) => ({ id: String(a.id), tags: Array.isArray(a.tags) ? a.tags.map(String) : [] }));
  }

  /** The account to use: the configured one (checked against the token's list), or the token's only account. */
  accountId(): Promise<string> {
    this.accountPromise ??= this.resolveAccount().catch((error: unknown) => {
      this.accountPromise = undefined;
      throw error;
    });
    return this.accountPromise;
  }

  private async resolveAccount(): Promise<string> {
    const wanted = this.options.accountId ?? env(OANDA_ENV_VARS[this.environment].account);
    if (wanted !== undefined && !ACCOUNT_ID.test(wanted)) throw new InvalidArgumentError(`${this.provider}: invalid account id ${wanted} (expected like 101-004-1234567-001)`);
    const list = await this.accounts();
    if (wanted !== undefined) {
      if (!list.some((a) => a.id === wanted)) throw new InvalidArgumentError(`${this.provider}: account ${wanted} is not one of this token's accounts (${list.map((a) => a.id).join(', ') || 'none'})`);
      return wanted;
    }
    if (list.length === 1) return list[0]!.id;
    const v = OANDA_ENV_VARS[this.environment].account;
    if (list.length === 0) throw new ProviderError(`${this.provider}: this token has no account`, { provider: this.provider });
    throw new InvalidArgumentError(`${this.provider}: this token has ${list.length} accounts (${list.map((a) => a.id).join(', ')}): set ${v} or pass accountId`);
  }

  /**
   * The account, refused unless it comes from the practice host. OANDA has no account field that tells practice
   * from live: the host decides (a practice token only opens practice accounts, on the practice host).
   */
  async practiceAccount(provider = this.provider): Promise<string> {
    const practiceHost = new URL(OANDA_HOSTS.practice).hostname;
    const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(this.host);
    if (this.environment !== 'practice' || (this.host !== practiceHost && !local)) {
      throw new OrderRefusedError(`${provider}: ${this.host} is not the fxTrade Practice host (${practiceHost}). Real money goes through oanda-live.`, { provider, reason: 'live' });
    }
    return this.accountId();
  }
}

/** `EUR/USD` → `EUR_USD`, `XAU/USD` → `XAU_USD`, `SPX500/USD` → `SPX500_USD`; `native` wins. */
export function oandaSymbol(inst: { base: string; quote: string; native?: string | undefined; symbol: string; assetClass: string }, provider = 'oanda'): string {
  if (inst.native) return inst.native;
  if (inst.assetClass === 'future') throw new InvalidArgumentError(`${provider}: futures are not traded on OANDA (got ${inst.symbol}); CFDs are pairs like SPX500/USD`);
  return `${inst.base}_${inst.quote}`;
}
