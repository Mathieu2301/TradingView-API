import { systemClock, type Clock } from '../core/clock.js';
import { AuthenticationError, InvalidArgumentError, NotSupportedError, ProviderError, RateLimitError, type TickwireError } from '../core/errors.js';
import { HttpClient, retryAfterMs, type FetchLike, type HttpMethod, type Query } from '../core/http.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import { isLoopback, loopbackFetch } from '../core/local-fetch.js';
import { RateLimiter, type RateLimitOptions } from '../core/rate-limiter.js';
import type { Instrument } from '../core/types.js';
import { isRecord } from '../core/util.js';

const ID = 'ibkr';
export const IBKR_GATEWAY_URL = 'https://localhost:5000/v1/api';

export interface IbkrGatewayOptions {
  /** Gateway API base (default `$IBKR_GATEWAY_URL` or https://localhost:5000/v1/api). Must be on this machine. */
  baseUrl?: string;
  /** `fetch` implementation. Default: certificate checks skipped for this machine only (the gateway's certificate is self-signed). */
  fetch?: FetchLike;
  /** Global budget (default 8 requests per second; IBKR allows 10). */
  rateLimit?: RateLimitOptions;
  timeoutMs?: number;
  retries?: number;
  clock?: Clock;
  /** Account to use when the login has several (default: the gateway's selected account). */
  accountId?: string;
}

/** A contract as IBKR knows it, with the tickwire instrument it stands for. */
export interface IbkrContract {
  conid: number;
  instrument: Instrument;
  /** `STK`, `FUT`, `CASH`… */
  secType: string;
  /** Futures: contract multiplier (ES 50, NQ 20, GC 100). 1 for stocks. */
  multiplier: number;
  /** Futures: last trading or expiration date, `YYYY-MM-DD`. */
  expiry?: string;
  exchange?: string;
  description?: string;
}

export interface IbkrAuthStatus {
  authenticated: boolean;
  connected: boolean;
  competing: boolean;
  message?: string;
}

export interface IbkrAccounts {
  accounts: string[];
  selectedAccount?: string;
  /** IBKR's own flag; undefined when the gateway does not send it. */
  isPaper?: boolean;
}

/** One result of `search`. */
export interface IbkrSearchResult {
  conid: number;
  symbol: string;
  description?: string;
  /** Security types offered for this underlying (`STK`, `FUT`, `OPT`…). */
  secTypes: string[];
  /** Futures months as IBKR lists them (`DEC26`). */
  months?: string[];
}

const msg = (body: unknown): string | undefined => {
  if (isRecord(body)) for (const k of ['error', 'message', 'msg']) if (typeof body[k] === 'string' && body[k]) return body[k] as string;
  return typeof body === 'string' && body.trim() ? body.trim().slice(0, 160) : undefined;
};

/** `20261218` or 20261218 → `2026-12-18`. */
export function ibkrDate(value: unknown): string | undefined {
  const s = String(value ?? '');
  return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : undefined;
}

const toInt = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

/** Pick the futures contract of a root for an instrument: by month or date of expiry, or the nearest one. */
export function pickFuture(rows: unknown[], inst: Instrument, today: string): { conid: number; expiry: string } | undefined {
  const contracts = rows
    .filter(isRecord)
    .map((r) => ({ conid: toInt(r.conid), expiry: ibkrDate(r.expirationDate) }))
    .filter((r): r is { conid: number; expiry: string } => r.conid !== undefined && r.expiry !== undefined)
    .sort((a, b) => a.expiry.localeCompare(b.expiry));
  if (inst.expiry) return contracts.find((c) => c.expiry.startsWith(inst.expiry!));
  return contracts.find((c) => c.expiry >= today);
}

/**
 * The user's own IBKR Client Portal Gateway, running on this machine: session, accounts and contracts.
 * The gateway must be started and logged in by the user (browser login with 2FA, once a day); tickwire never
 * automates that login. Shared by `IbkrProvider` and `IbkrPaperBroker`.
 */
export class IbkrGateway {
  readonly baseUrl: string;
  private readonly http: HttpClient;
  private readonly clock: Clock;
  private readonly slow: Map<string, RateLimiter> = new Map();
  private readonly contracts = new Map<string, Promise<IbkrContract>>();
  private readonly byConid = new Map<number, IbkrContract>();
  private readonly searched = new Set<string>();
  private session: Promise<IbkrAccounts> | undefined;
  readonly accountId: string | undefined;

  constructor(options: IbkrGatewayOptions = {}) {
    const env = typeof process !== 'undefined' ? process.env : {};
    this.baseUrl = (options.baseUrl ?? env.IBKR_GATEWAY_URL ?? IBKR_GATEWAY_URL).replace(/\/$/, '');
    let host: string;
    try {
      host = new URL(this.baseUrl).hostname;
    } catch {
      throw new InvalidArgumentError(`ibkr: invalid gateway URL ${this.baseUrl}`);
    }
    if (!isLoopback(host) && !options.fetch) {
      throw new InvalidArgumentError(`ibkr: the Client Portal Gateway must run on this machine (got ${host}); IBKR only accepts calls from where it was logged in`);
    }
    this.accountId = options.accountId ?? env.IBKR_ACCOUNT_ID;
    this.clock = options.clock ?? systemClock;
    this.http = new HttpClient({
      provider: ID,
      baseUrl: this.baseUrl,
      limiter: new RateLimiter(options.rateLimit ?? { capacity: 5, refillPerSecond: 8 }, this.clock),
      clock: this.clock,
      fetch: options.fetch ?? loopbackFetch(),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.retries !== undefined ? { retries: options.retries } : {}),
      mapError: (status, body, headers): TickwireError | undefined => this.mapError(status, body, headers),
    });
  }

  private mapError(status: number, body: unknown, headers: Headers): TickwireError | undefined {
    const text = msg(body);
    if (status === 401) {
      return new AuthenticationError(`ibkr: the gateway session is not logged in. Open ${new URL(this.baseUrl).origin} in a browser on this machine and log in (paper username for paper trading).`, { provider: ID });
    }
    if (status === 429) {
      const after = retryAfterMs(headers);
      return new RateLimitError('ibkr: rate limited by the gateway (IBKR puts the IP in a penalty box for 10-15 minutes)', { provider: ID, retryAfterMs: after ?? 60_000 });
    }
    if (text) return new ProviderError(`ibkr: ${text}`, { provider: ID, status });
    return undefined;
  }

  /** Raw call to the gateway. `slow` names a per-endpoint limit of one call per `everyMs`. */
  async call<T = unknown>(method: HttpMethod, path: string, init: { query?: Query; body?: unknown; retries?: number; slow?: { key: string; everyMs: number } } = {}): Promise<T> {
    if (init.slow) await this.slowLimiter(init.slow.key, init.slow.everyMs).acquire();
    // Relative to the base URL: a leading slash would drop its `/v1/api`.
    const { data } = await this.http.send<T>(path.replace(/^\/+/, ''), {
      method,
      ...(init.query ? { query: init.query } : {}),
      ...(init.body !== undefined ? { body: JSON.stringify(init.body), headers: { 'content-type': 'application/json' } } : {}),
      ...(init.retries !== undefined ? { retries: init.retries } : {}),
    });
    if (isRecord(data) && typeof data.error === 'string' && data.error) throw new ProviderError(`ibkr: ${data.error}`, { provider: ID });
    return data;
  }

  private slowLimiter(key: string, everyMs: number): RateLimiter {
    let l = this.slow.get(key);
    if (!l) this.slow.set(key, (l = new RateLimiter({ capacity: 1, refillPerSecond: 1000 / everyMs }, this.clock)));
    return l;
  }

  /** Wait on the gateway's clock. */
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return this.clock.sleep(ms, signal);
  }

  /** Today in UTC, `YYYY-MM-DD`, on the gateway's clock. */
  today(): string {
    return new Date(this.clock.now()).toISOString().slice(0, 10);
  }

  async authStatus(): Promise<IbkrAuthStatus> {
    const s = await this.call<unknown>('POST', '/iserver/auth/status');
    if (!isRecord(s)) throw new ProviderError('ibkr: unexpected auth status payload', { provider: ID });
    return {
      authenticated: s.authenticated === true,
      connected: s.connected === true,
      competing: s.competing === true,
      ...(typeof s.message === 'string' && s.message ? { message: s.message } : {}),
    };
  }

  /** Keep the session alive (call about once a minute; `keepAlive()` does it for you). */
  async tickle(): Promise<void> {
    await this.call('POST', '/tickle', { retries: 0 });
  }

  /** Tickle every `everyMs` (default 60 s) until the returned function is called. Errors are passed to `onError`. */
  keepAlive(everyMs = 60_000, onError?: (error: unknown) => void): () => void {
    const timer = setInterval(() => void this.tickle().catch((e: unknown) => onError?.(e)), everyMs);
    (timer as { unref?: () => void }).unref?.();
    return () => clearInterval(timer);
  }

  /**
   * Open (or reuse) the brokerage session: auth status, `ssodh/init` when needed, then `/iserver/accounts`.
   * Throws AuthenticationError when nobody is logged in to the gateway.
   */
  ready(): Promise<IbkrAccounts> {
    this.session ??= this.open().catch((e: unknown) => {
      this.session = undefined;
      throw e;
    });
    return this.session;
  }

  /** Forget the session, after a midnight reset or a new login. */
  reset(): void {
    this.session = undefined;
  }

  private async open(): Promise<IbkrAccounts> {
    let status = await this.authStatus();
    if (!status.authenticated) {
      await this.call('POST', '/iserver/auth/ssodh/init', { body: { publish: true, compete: true }, retries: 0 }).catch(() => undefined);
      await this.clock.sleep(2_000);
      status = await this.authStatus();
    }
    if (!status.authenticated) {
      throw new AuthenticationError(
        `ibkr: no brokerage session. Start the Client Portal Gateway, open ${new URL(this.baseUrl).origin} in a browser on this machine and log in${status.competing ? ' (another session, TWS or the mobile app, is using this username)' : ''}.`,
        { provider: ID },
      );
    }
    for (let i = 0; i < 3; i++) {
      const accounts = parseAccounts(await this.call<unknown>('GET', '/iserver/accounts'));
      if (accounts.accounts.length > 0) return accounts;
      await this.clock.sleep(1_000);
    }
    throw new ProviderError('ibkr: the gateway lists no account yet; try again in a few seconds', { provider: ID });
  }

  /** The account orders and portfolio calls use. */
  async account(): Promise<string> {
    const a = await this.ready();
    const id = this.accountId ?? a.selectedAccount ?? a.accounts[0]!;
    if (!a.accounts.includes(id)) throw new InvalidArgumentError(`ibkr: account ${id} is not available on this login (${a.accounts.join(', ')})`);
    return id;
  }

  /** Underlyings matching a symbol or a name, with their security types. */
  async search(text: string, options: { name?: boolean; secType?: string } = {}): Promise<IbkrSearchResult[]> {
    await this.ready();
    const rows = await this.call<unknown>('GET', '/iserver/secdef/search', {
      query: { symbol: text, ...(options.name ? { name: true } : {}), ...(options.secType ? { secType: options.secType } : {}) },
    });
    this.searched.add(`${text.toUpperCase()}|${options.secType ?? ''}`);
    return (Array.isArray(rows) ? rows : []).filter(isRecord).flatMap(parseSearch);
  }

  /** Non-expired futures of a root, nearest first. */
  async futures(root: string): Promise<{ conid: number; expiry: string; symbol: string }[]> {
    await this.ready();
    const body = await this.call<unknown>('GET', '/trsrv/futures', { query: { symbols: root.toUpperCase() } });
    const rows = isRecord(body) && Array.isArray(body[root.toUpperCase()]) ? (body[root.toUpperCase()] as unknown[]) : [];
    return rows
      .filter(isRecord)
      .map((r) => ({ conid: toInt(r.conid), expiry: ibkrDate(r.expirationDate) }))
      .filter((r): r is { conid: number; expiry: string } => r.conid !== undefined && r.expiry !== undefined)
      .sort((a, b) => a.expiry.localeCompare(b.expiry))
      .map((r) => ({ ...r, symbol: `${root.toUpperCase()}@${r.expiry.slice(0, 7)}` }));
  }

  /** The contract an instrument stands for (cached): `AAPL`, `ES@2026-12`, `ES` (nearest), or any `native` conid. */
  contract(input: InstrumentLike): Promise<IbkrContract> {
    const inst = toInstrument(input);
    const key = `${inst.assetClass}|${inst.symbol}|${inst.native ?? ''}`;
    let p = this.contracts.get(key);
    if (!p) {
      p = this.resolve(inst).then((c) => {
        this.byConid.set(c.conid, c);
        return c;
      });
      p.catch(() => this.contracts.delete(key));
      this.contracts.set(key, p);
    }
    return p;
  }

  /** The instrument of a conid seen before in this process, if any. */
  known(conid: number): IbkrContract | undefined {
    return this.byConid.get(conid);
  }

  /**
   * The instrument of a conid met in an order, a position or a fill: the one it was resolved from in this process,
   * otherwise rebuilt from the row (`AAPL`, `ES@2026-12` from the expiry, a forex pair) with the conid as `native`.
   */
  async instrumentOf(conid: number, hint: { symbol?: string | undefined; secType?: string | undefined; expiry?: string | undefined }): Promise<Instrument> {
    const seen = this.byConid.get(conid);
    if (seen) return seen.instrument;
    const secType = (hint.secType ?? '').toUpperCase();
    const symbol = hint.symbol?.trim().toUpperCase();
    const expiry = secType === 'FUT' && symbol && !hint.expiry ? (await this.info(conid).catch(() => undefined))?.expiry : hint.expiry;
    const inst = rowInstrument(String(conid), secType, symbol, expiry);
    this.byConid.set(conid, { conid, instrument: inst, secType: secType || 'STK', multiplier: 1 });
    return inst;
  }

  private async resolve(inst: Instrument): Promise<IbkrContract> {
    await this.ready();
    if (inst.native !== undefined) return this.byNative(inst);
    if (inst.assetClass === 'stock') return this.stock(inst);
    if (inst.assetClass === 'future') return this.future(inst);
    throw new NotSupportedError(`ibkr: give the conid of ${inst.symbol} as native (instrument('${inst.symbol}', { assetClass: '${inst.assetClass}', native: '12087792' })); find it with tickwire ibkr search`, { provider: ID });
  }

  private async byNative(inst: Instrument): Promise<IbkrContract> {
    const conid = toInt(inst.native);
    if (conid === undefined) throw new InvalidArgumentError(`ibkr: native must be a conid (digits), got ${inst.native}`);
    const info = await this.info(conid);
    return { ...info, instrument: inst };
  }

  private async stock(inst: Instrument): Promise<IbkrContract> {
    const body = await this.call<unknown>('GET', '/trsrv/stocks', { query: { symbols: inst.base } });
    const entries = isRecord(body) && Array.isArray(body[inst.base]) ? (body[inst.base] as unknown[]).filter(isRecord) : [];
    const contracts = entries.flatMap((e) => (Array.isArray(e.contracts) ? e.contracts.filter(isRecord) : []));
    const pick = contracts.find((c) => c.isUS === true) ?? contracts[0];
    const conid = toInt(pick?.conid);
    if (conid === undefined) throw new ProviderError(`ibkr: no stock contract for ${inst.symbol}`, { provider: ID });
    const name = entries[0] && typeof entries[0].name === 'string' ? entries[0].name : undefined;
    return { conid, instrument: inst, secType: 'STK', multiplier: 1, ...(typeof pick?.exchange === 'string' ? { exchange: pick.exchange } : {}), ...(name ? { description: name } : {}) };
  }

  private async future(inst: Instrument): Promise<IbkrContract> {
    // The docs ask for a search before market data on derivatives.
    if (!this.searched.has(`${inst.base}|FUT`)) await this.search(inst.base, { secType: 'FUT' }).catch(() => undefined);
    const body = await this.call<unknown>('GET', '/trsrv/futures', { query: { symbols: inst.base } });
    const rows = isRecord(body) && Array.isArray(body[inst.base]) ? (body[inst.base] as unknown[]) : [];
    const pick = pickFuture(rows, inst, this.today());
    if (!pick) throw new ProviderError(`ibkr: no live ${inst.base} future${inst.expiry ? ` expiring in ${inst.expiry}` : ''} (expired contracts are not listed)`, { provider: ID });
    const info = await this.info(pick.conid).catch(() => undefined);
    return { conid: pick.conid, instrument: inst, secType: 'FUT', multiplier: info?.multiplier ?? NaN, expiry: pick.expiry, ...(info?.exchange ? { exchange: info.exchange } : {}), ...(info?.description ? { description: info.description } : {}) };
  }

  /** Contract details by conid (`/iserver/contract/{conid}/info`). */
  async info(conid: number): Promise<Omit<IbkrContract, 'instrument'> & { instrument?: Instrument }> {
    const body = await this.call<unknown>('GET', `/iserver/contract/${conid}/info`);
    if (!isRecord(body)) throw new ProviderError(`ibkr: no contract ${conid}`, { provider: ID });
    return parseInfo(conid, body);
  }
}

/** Rebuild an instrument from an order, position or fill row; the conid stays as `native`. */
function rowInstrument(native: string, secType: string, symbol: string | undefined, expiry: string | undefined): Instrument {
  try {
    if (!symbol) return toInstrument(native, { native });
    if (secType === 'STK' || secType === '') return toInstrument(symbol, { assetClass: 'stock', native });
    if (secType === 'FUT') return toInstrument(expiry ? `${symbol}@${expiry.slice(0, 7)}` : symbol, { assetClass: 'future', native });
    if (secType === 'CASH' && symbol.includes('.')) return toInstrument(symbol.replace('.', '/'), { assetClass: 'forex', native });
    return toInstrument(symbol, { native });
  } catch {
    return toInstrument(native, { native });
  }
}

function parseAccounts(body: unknown): IbkrAccounts {
  if (!isRecord(body)) throw new ProviderError('ibkr: unexpected accounts payload', { provider: ID });
  const accounts = Array.isArray(body.accounts) ? body.accounts.filter((a): a is string => typeof a === 'string') : [];
  return {
    accounts,
    ...(typeof body.selectedAccount === 'string' && body.selectedAccount ? { selectedAccount: body.selectedAccount } : {}),
    ...(typeof body.isPaper === 'boolean' ? { isPaper: body.isPaper } : {}),
  };
}

function parseSearch(r: Record<string, unknown>): IbkrSearchResult[] {
  const conid = toInt(r.conid);
  if (conid === undefined || typeof r.symbol !== 'string') return [];
  const sections = Array.isArray(r.sections) ? r.sections.filter(isRecord) : [];
  const secTypes = [...new Set(sections.map((s) => String(s.secType ?? '')).filter(Boolean))];
  if (typeof r.secType === 'string' && !secTypes.includes(r.secType)) secTypes.unshift(r.secType);
  const fut = sections.find((s) => s.secType === 'FUT' && typeof s.months === 'string');
  const description = [r.companyName, r.companyHeader, r.description].find((d): d is string => typeof d === 'string' && d.trim() !== '');
  return [
    {
      conid,
      symbol: r.symbol,
      secTypes,
      ...(description ? { description: description.trim() } : {}),
      ...(fut ? { months: String(fut.months).split(';').filter(Boolean) } : {}),
    },
  ];
}

/** `/iserver/contract/{conid}/info`: the docs' example uses snake_case, the field list camelCase; read both. */
export function parseInfo(conid: number, r: Record<string, unknown>): Omit<IbkrContract, 'instrument'> {
  const pick = (...keys: string[]) => keys.map((k) => r[k]).find((v) => v !== undefined && v !== null && v !== '');
  const secType = String(pick('instrument_type', 'secType', 'sec_type') ?? 'STK');
  const mult = Number(pick('multiplier'));
  const expiry = ibkrDate(pick('maturity_date', 'maturityDate', 'expiry'));
  const exchange = pick('exchange', 'listing_exchange');
  const description = pick('company_name', 'companyName', 'local_symbol', 'symbol');
  return {
    conid,
    secType,
    // A future without a known multiplier stays NaN: the guard then refuses to value its orders.
    multiplier: Number.isFinite(mult) && mult > 0 ? mult : secType === 'FUT' ? NaN : 1,
    ...(expiry ? { expiry } : {}),
    ...(typeof exchange === 'string' ? { exchange } : {}),
    ...(typeof description === 'string' ? { description } : {}),
  };
}
