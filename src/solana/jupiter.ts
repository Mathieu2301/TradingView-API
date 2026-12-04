import { systemClock, type Clock } from '../core/clock.js';
import { AuthenticationError, NotSupportedError, ProviderError, RateLimitError } from '../core/errors.js';
import { HttpClient, retryAfterMs, type FetchLike } from '../core/http.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { CandleQuery, Provider, ProviderCapabilities, RequestOptions } from '../core/provider.js';
import { RateLimiter, type RateLimitOptions } from '../core/rate-limiter.js';
import type { StreamOptions, TickStream } from '../core/stream.js';
import type { Timeframe } from '../core/timeframe.js';
import type { Candle, Instrument, Quote, Trade } from '../core/types.js';
import { isRecord, num } from '../core/util.js';
import { TokenBook } from './tokens.js';

export const JUPITER_API = 'https://api.jup.ag';
/** Jupiter's swap aggregator program (v6), the only swap program a TickWire swap calls directly. */
export const JUPITER_PROGRAM = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
const ID = 'jupiter';

export interface JupiterOptions {
  /** Default `$JUPITER_API_KEY`; without a key, Jupiter's keyless access (about one request every 2 s). */
  apiKey?: string;
  /** Default `https://api.jup.ag`. */
  baseUrl?: string;
  fetch?: FetchLike;
  clock?: Clock;
  /** Default: 0.5 request per second without a key, 1 with one (Jupiter's free tiers). */
  rateLimit?: RateLimitOptions;
  timeoutMs?: number;
  retries?: number;
  /** Your names for tokens outside the built-in list: `{ SYMBOL: mint }`. */
  tokens?: Record<string, string>;
}

/** An instruction as `/swap/v2/build` returns it. */
export interface JupiterInstruction {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  /** Base64. */
  data: string;
}

/** The answer of `GET /swap/v2/build`: a quote and the raw instructions of the swap. */
export interface JupiterBuild {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  /** Least output accepted after slippage (raw units). */
  otherAmountThreshold: string;
  swapMode: string;
  slippageBps: number;
  /** Decimal ratio: `0.001` is 0.1 %. */
  priceImpactPct: string;
  routePlan: { swapInfo: { label?: string; inputMint: string; outputMint: string } }[];
  computeBudgetInstructions: JupiterInstruction[];
  setupInstructions: JupiterInstruction[];
  swapInstruction: JupiterInstruction;
  cleanupInstruction?: JupiterInstruction | null;
  otherInstructions: JupiterInstruction[];
  addressesByLookupTableAddress: Record<string, string[]>;
}

export interface BuildRequest {
  inputMint: string;
  outputMint: string;
  /** Raw amount of the input token. */
  amount: bigint;
  /** Public key of the wallet that signs and pays. */
  taker: string;
  slippageBps: number;
  /** Byte budget of the bare swap (default 1 100, leaving room for TickWire's own instructions). */
  maxBytes?: number;
}

function envKey(): string | undefined {
  return typeof process !== 'undefined' ? process.env.JUPITER_API_KEY : undefined;
}

function checkInstruction(i: unknown): JupiterInstruction {
  if (!isRecord(i) || typeof i.programId !== 'string' || typeof i.data !== 'string' || !Array.isArray(i.accounts)) throw new ProviderError('jupiter: unexpected instruction in build answer', { provider: ID });
  return i as unknown as JupiterInstruction;
}

/** Jupiter's Swap API V2 (`/build`, the Metis router: no Jupiter swap fee) and Price API V3, with the user's own access. */
export class JupiterClient {
  private readonly http: HttpClient;
  readonly host: string;

  constructor(options: JupiterOptions = {}) {
    const apiKey = options.apiKey ?? envKey();
    const clock = options.clock ?? systemClock;
    const baseUrl = options.baseUrl ?? JUPITER_API;
    this.host = new URL(baseUrl).hostname;
    this.http = new HttpClient({
      provider: ID,
      baseUrl,
      clock,
      limiter: new RateLimiter(options.rateLimit ?? { capacity: 2, refillPerSecond: apiKey ? 1 : 0.5 }, clock),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.retries !== undefined ? { retries: options.retries } : {}),
      ...(apiKey ? { headers: { 'x-api-key': apiKey } } : {}),
      mapError: (status, body, headers) => {
        const message = isRecord(body) && typeof body.error === 'string' ? body.error : typeof body === 'string' ? body.slice(0, 160) : undefined;
        if (status === 401 || status === 403) return new AuthenticationError(`jupiter: access refused (HTTP ${status}${message ? `: ${message}` : ''}); check JUPITER_API_KEY`, { provider: ID });
        if (status === 429) {
          const after = retryAfterMs(headers);
          return new RateLimitError('jupiter: rate limited (HTTP 429); a free key from the Jupiter developer portal raises the limit', { provider: ID, ...(after !== undefined ? { retryAfterMs: after } : {}) });
        }
        return new ProviderError(`jupiter: ${message ?? `HTTP ${status}`}`, { provider: ID, status });
      },
    });
  }

  /** Quote and raw instructions of a swap that spends exactly `amount` of the input token. */
  async build(request: BuildRequest): Promise<JupiterBuild> {
    const body = await this.http.get<unknown>('/swap/v2/build', {
      inputMint: request.inputMint,
      outputMint: request.outputMint,
      amount: request.amount.toString(),
      taker: request.taker,
      slippageBps: request.slippageBps,
      maxBytes: request.maxBytes ?? 1100,
      wrapAndUnwrapSol: true,
    });
    if (!isRecord(body) || typeof body.outAmount !== 'string' || typeof body.otherAmountThreshold !== 'string' || !isRecord(body.swapInstruction)) {
      throw new ProviderError('jupiter: unexpected build answer', { provider: ID });
    }
    const list = (v: unknown) => (Array.isArray(v) ? v.map(checkInstruction) : []);
    return {
      ...(body as unknown as JupiterBuild),
      computeBudgetInstructions: list(body.computeBudgetInstructions),
      setupInstructions: list(body.setupInstructions),
      swapInstruction: checkInstruction(body.swapInstruction),
      cleanupInstruction: body.cleanupInstruction ? checkInstruction(body.cleanupInstruction) : null,
      otherInstructions: list(body.otherInstructions),
      addressesByLookupTableAddress: isRecord(body.addressesByLookupTableAddress) ? (body.addressesByLookupTableAddress as Record<string, string[]>) : {},
    };
  }

  /** USD prices by mint (Price API V3, 50 mints per call). Tokens Jupiter cannot price reliably are absent. */
  async prices(mints: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const unique = [...new Set(mints)];
    for (let i = 0; i < unique.length; i += 50) {
      const body = await this.http.get<unknown>('/price/v3', { ids: unique.slice(i, i + 50).join(',') });
      if (!isRecord(body)) throw new ProviderError('jupiter: unexpected price answer', { provider: ID });
      for (const [mint, row] of Object.entries(body)) {
        if (isRecord(row) && typeof row.usdPrice === 'number' && Number.isFinite(row.usdPrice) && row.usdPrice > 0) out.set(mint, row.usdPrice);
      }
    }
    return out;
  }
}

/**
 * Prices of Solana tokens from Jupiter's Price API (`getQuote` only: a reference price, not an order book; Jupiter
 * has no candle history). Instruments name tokens by listed symbol or mint: `JITOSOL/USDC`, `SOL/USDC`, or
 * `instrument('MYTOKEN/USDC', { native: '<baseMint>/<quoteMint>' })`.
 */
export class JupiterProvider implements Provider {
  readonly id = ID;
  readonly capabilities: ProviderCapabilities = { candleTimeframes: [], streamTimeframes: [], candlesFromTrades: false, quotes: true, trades: false };
  readonly client: JupiterClient;
  readonly tokens: TokenBook;
  private readonly clock: Clock;

  constructor(options: JupiterOptions = {}) {
    this.client = new JupiterClient(options);
    this.tokens = new TokenBook(options.tokens);
    this.clock = options.clock ?? systemClock;
  }

  /** `baseMint/quoteMint`. */
  nativeSymbol(input: InstrumentLike): string {
    const [base, quote] = mintsOf(toInstrument(input, { assetClass: 'crypto' }), this.tokens);
    return `${base}/${quote}`;
  }

  /** Price of the base in the quote, from both tokens' USD prices; bid = ask = last, sizes 0. */
  async getQuote(input: InstrumentLike, _options?: RequestOptions): Promise<Quote> {
    const inst = toInstrument(input, { assetClass: 'crypto' });
    const [base, quote] = mintsOf(inst, this.tokens);
    const prices = await this.client.prices([base, quote]);
    const b = prices.get(base);
    const q = prices.get(quote);
    if (b === undefined || q === undefined) throw new ProviderError(`jupiter: no reliable price for ${b === undefined ? inst.base : inst.quote}`, { provider: ID });
    const price = num(b / q, 'price', ID);
    return { instrument: inst, time: this.clock.now(), bid: price, ask: price, last: price, bidSize: 0, askSize: 0 };
  }

  getCandles(_instrument: InstrumentLike, _timeframe: Timeframe, _query?: CandleQuery): Promise<Candle[]> {
    return Promise.reject(new NotSupportedError('jupiter: no candle history (Jupiter offers current prices only); use a venue provider for candles', { provider: ID }));
  }

  streamTrades(_instrument: InstrumentLike, _options?: StreamOptions): TickStream<Trade> {
    throw new NotSupportedError('jupiter: no trade feed', { provider: ID });
  }

  streamCandles(_instrument: InstrumentLike, _timeframe: Timeframe, _options?: StreamOptions): TickStream<Candle> {
    throw new NotSupportedError('jupiter: no candle feed; poll getQuote instead', { provider: ID });
  }
}

/** The two mints of a pair: from `instrument.native` (`baseMint/quoteMint`) or the token book. */
export function mintsOf(inst: Instrument, book: TokenBook): [string, string] {
  if (inst.native) {
    const [a, b] = inst.native.split('/');
    if (a && b) return [book.mint(a), book.mint(b)];
  }
  return [book.mint(inst.base), book.mint(inst.quote)];
}
