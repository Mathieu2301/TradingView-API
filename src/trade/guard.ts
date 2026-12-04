import { mkdir, readFile, rm, writeFile, appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { systemClock, type Clock } from '../core/clock.js';
import { InvalidArgumentError, OrderRefusedError, type RefusalReason } from '../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { Instrument } from '../core/types.js';
import { assertHost } from './common.js';
import { isOrderOpen, type Account, type Broker, type BrokerEnvironment, type NormalizedOrder, type Order, type OrderRequest, type Position } from './types.js';

/** Limits set by the trader. Every order goes through all of them; none can be turned off from the order itself. */
export interface GuardLimits {
  /** The only instruments the agent may trade (`BTC/USDT`, `AAPL`). */
  instruments: InstrumentLike[];
  /** Largest value of one order, in the quote currency. */
  maxOrderNotional: number;
  /** Largest size of one order, in base units (shares, coins). */
  maxOrderSize?: number;
  /** Largest position after the order, in base units, open orders on the same side included. */
  maxPosition?: number;
  /** Largest position value after the order, in the quote currency. */
  maxPositionNotional?: number;
  /** Stop opening or growing positions once the day's loss reaches this amount (account currency, positive). */
  dailyLossLimit?: number;
  /** Most orders the guard sends per day (UTC). */
  maxOrdersPerDay?: number;
  /** Allow selling more than is held (default false). */
  allowShort?: boolean;
  /**
   * Accept a real-money broker (`alpaca-live`, `binance-live`, `ibkr-live`). Off by default: only the trader
   * should turn it on. A live guard also needs `dailyLossLimit` and `maxOrderSize`.
   */
  live?: boolean;
  /**
   * On-chain brokers (`solana`, `solana-live`): the only token mints the agent may swap, on both sides of a swap.
   * Required for them. Mints, never tickers: anyone can create a token with a known ticker.
   */
  allowedMints?: string[];
  /** On-chain swaps: most slippage an order may accept, in basis points (default 50, i.e. 0.5 %). */
  maxSlippageBps?: number;
  /** On-chain swaps: most priority fee per transaction, in lamports (default 100 000, i.e. 0.0001 SOL). */
  maxPriorityFeeLamports?: number;
  /** On-chain swaps: most gap between the route's price and the reference price, in basis points (default 100). */
  maxPriceImpactBps?: number;
}

export const SWAP_DEFAULTS = { maxSlippageBps: 50, maxPriorityFeeLamports: 100_000, maxPriceImpactBps: 100 } as const;

/** What the guard is about to send, given to `confirm` and returned by dry runs. */
export interface OrderProposal {
  broker: string;
  environment: BrokerEnvironment;
  order: NormalizedOrder;
  /** Price used to value the order: the limit price, or the current ask (buy) or bid (sell). */
  price: number;
  size: number;
  /** Value of the order: size × price × multiplier, in the quote currency. */
  notional: number;
  /** Contract multiplier used for futures (ES 50); 1 otherwise. */
  multiplier: number;
  position: { before: number; after: number };
  /** The day's result so far, in the account currency. */
  dayPnl: number;
}

export interface GuardEvent {
  time: number;
  broker: string;
  action: 'placed' | 'dry_run' | 'existing' | 'refused' | 'kill' | 'resume';
  reason?: RefusalReason;
  message?: string;
  clientOrderId?: string;
  orderId?: string;
  proposal?: OrderProposal;
}

export interface GuardOptions extends GuardLimits {
  /** Check everything (and validate on the broker when it can), send nothing. */
  dryRun?: boolean;
  /** Called before each order; return false to refuse it. Ask the trader here. */
  confirm?: (proposal: OrderProposal) => boolean | Promise<boolean>;
  /** Directory of the kill switch, the daily counters and the journal (default `defaultStateDir()`); `false` keeps them in memory. */
  stateDir?: string | false;
  /** Called for every decision. The same events go to `journal.jsonl` in the state directory. */
  onEvent?: (event: GuardEvent) => void;
  clock?: Clock;
}

export type GuardResult =
  | { status: 'placed'; order: Order; proposal: OrderProposal }
  | { status: 'existing'; order: Order }
  | { status: 'dry_run'; proposal: OrderProposal };

/** A broker behind the trader's limits: the only way tickwire places orders. */
export interface GuardedBroker {
  readonly broker: Broker;
  readonly limits: Readonly<GuardLimits>;
  /** Check the order against every limit, ask `confirm`, then send it (or not, in a dry run). Throws OrderRefusedError. */
  placeOrder(request: OrderRequest): Promise<GuardResult>;
  /** Same checks, never sends. */
  preview(request: OrderRequest): Promise<OrderProposal>;
  /** Engage the kill switch: refuse every new order, on every guard sharing the state directory, then cancel this broker's open orders. */
  kill(reason?: string): Promise<{ canceled: number }>;
  /** Release the kill switch. */
  resume(): Promise<void>;
  killed(): Promise<boolean>;
}

/** `$TICKWIRE_STATE`, or `$XDG_STATE_HOME/tickwire`, or `~/.local/state/tickwire`. */
export async function defaultStateDir(): Promise<string> {
  const { homedir } = await import('node:os');
  const env = process.env;
  if (env.TICKWIRE_STATE) return env.TICKWIRE_STATE;
  return join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'tickwire');
}

/** Engage the kill switch shared by every guard using this state directory: no guard sends a new order until released. */
export async function engageKillSwitch(reason = 'kill switch', stateDir?: string): Promise<void> {
  await new GuardState(stateDir ?? (await defaultStateDir())).setKilled(reason, Date.now());
}

/** Release the kill switch. */
export async function releaseKillSwitch(stateDir?: string): Promise<void> {
  await new GuardState(stateDir ?? (await defaultStateDir())).setKilled(undefined, Date.now());
}

interface DayState {
  day: string;
  startEquity: number;
  orders: number;
}

/** Kill switch, daily counters and journal, on disk or in memory. */
class GuardState {
  private memory: { killed?: string; days: Record<string, DayState> } = { days: {} };
  constructor(private readonly dir: string | undefined) {}

  private path(name: string): string {
    return join(this.dir!, name);
  }

  async killed(): Promise<boolean> {
    if (!this.dir) return this.memory.killed !== undefined;
    return readFile(this.path('kill-switch'), 'utf8').then(
      () => true,
      () => false,
    );
  }

  async setKilled(reason: string | undefined, time: number): Promise<void> {
    if (!this.dir) {
      if (reason === undefined) delete this.memory.killed;
      else this.memory.killed = reason;
      return;
    }
    if (reason === undefined) return rm(this.path('kill-switch'), { force: true });
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.path('kill-switch'), JSON.stringify({ at: new Date(time).toISOString(), reason }) + '\n');
  }

  async day(broker: string): Promise<DayState | undefined> {
    if (!this.dir) return this.memory.days[broker];
    try {
      const all = JSON.parse(await readFile(this.path('daily.json'), 'utf8')) as Record<string, DayState>;
      return all[broker];
    } catch {
      return undefined;
    }
  }

  async setDay(broker: string, state: DayState): Promise<void> {
    if (!this.dir) {
      this.memory.days[broker] = state;
      return;
    }
    let all: Record<string, DayState> = {};
    try {
      all = JSON.parse(await readFile(this.path('daily.json'), 'utf8')) as Record<string, DayState>;
    } catch {
      // first write
    }
    all[broker] = state;
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.path('daily.json'), JSON.stringify(all, null, 2) + '\n');
  }

  async journal(event: GuardEvent): Promise<void> {
    if (!this.dir) return;
    const file = this.path('journal.jsonl');
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, JSON.stringify(event) + '\n');
  }
}

function checkLimits(limits: GuardLimits): Instrument[] {
  if (!Array.isArray(limits.instruments) || limits.instruments.length === 0) throw new InvalidArgumentError('guard: list the instruments the agent may trade');
  const positive = (v: number | undefined, name: string, required = false) => {
    if ((v === undefined && required) || (v !== undefined && !(Number.isFinite(v) && v > 0))) throw new InvalidArgumentError(`guard: ${name} must be a positive number`);
  };
  positive(limits.maxOrderNotional, 'maxOrderNotional', true);
  positive(limits.maxOrderSize, 'maxOrderSize');
  positive(limits.maxPosition, 'maxPosition');
  positive(limits.maxPositionNotional, 'maxPositionNotional');
  positive(limits.dailyLossLimit, 'dailyLossLimit');
  if (limits.maxOrdersPerDay !== undefined && !(Number.isInteger(limits.maxOrdersPerDay) && limits.maxOrdersPerDay > 0)) throw new InvalidArgumentError('guard: maxOrdersPerDay must be a positive integer');
  checkSwapLimits(limits);
  return limits.instruments.map((i) => toInstrument(i));
}

function checkSwapLimits(limits: GuardLimits): void {
  const integer = (v: number | undefined, name: string, max: number) => {
    if (v !== undefined && !(Number.isInteger(v) && v >= 0 && v <= max)) throw new InvalidArgumentError(`guard: ${name} must be an integer from 0 to ${max}`);
  };
  integer(limits.maxSlippageBps, 'maxSlippageBps', 10_000);
  integer(limits.maxPriceImpactBps, 'maxPriceImpactBps', 10_000);
  integer(limits.maxPriorityFeeLamports, 'maxPriorityFeeLamports', 1e9);
  if (limits.allowedMints !== undefined && !(Array.isArray(limits.allowedMints) && limits.allowedMints.every((m) => typeof m === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m)))) {
    throw new InvalidArgumentError('guard: allowedMints must be a list of token mint addresses');
  }
}

/** Same holding? Crypto by base asset (a spot balance has no quote), anything else by symbol. */
function sameHolding(a: Instrument, b: Instrument): boolean {
  return a.assetClass === 'crypto' && b.assetClass === 'crypto' ? a.base === b.base : a.symbol === b.symbol;
}

const signed = (side: 'buy' | 'sell', size: number) => (side === 'buy' ? size : -size);

/** Size still to fill on open orders of this holding, on the given side. */
function pendingSize(orders: Order[], inst: Instrument, side: 'buy' | 'sell', price: number): number {
  let total = 0;
  for (const o of orders) {
    if (!isOrderOpen(o) || o.side !== side || !sameHolding(o.instrument, inst)) continue;
    const size = o.size ?? (o.notional !== undefined ? o.notional / (o.limitPrice ?? price) : 0);
    total += Math.max(0, size - o.filledSize);
  }
  return total;
}

function referencePrice(order: NormalizedOrder, quote: { bid: number; ask: number } | undefined): number | undefined {
  if (order.limitPrice !== undefined) return order.limitPrice;
  const side = quote ? (order.side === 'buy' ? quote.ask : quote.bid) : undefined;
  const price = Math.max(side ?? 0, order.stopPrice ?? 0);
  return price > 0 ? price : undefined;
}

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Sandboxes always; a live broker only when the trader opted in, with a loss limit and a size limit. */
function checkEnvironment(broker: Broker, options: GuardOptions): void {
  const env: string = broker.environment;
  if ((broker.network || env === 'unsigned') && !options.allowedMints?.length) throw new InvalidArgumentError(`${broker.id}: an on-chain guard needs allowedMints, the token mints the agent may swap`);
  if (env === 'unsigned') return;
  if (env === 'paper' || env === 'testnet') {
    assertHost(broker.id, `https://${broker.host}`, 'sandbox');
    return;
  }
  if (env !== 'live') throw new OrderRefusedError(`${broker.id}: unknown environment ${env}`, { provider: broker.id, reason: 'live' });
  if (options.live !== true) {
    throw new OrderRefusedError(`${broker.id} trades real money: the trader must set live: true in the limits to allow it`, { provider: broker.id, reason: 'live' });
  }
  if (options.dailyLossLimit === undefined || options.maxOrderSize === undefined) {
    throw new InvalidArgumentError(`${broker.id}: a live guard needs dailyLossLimit and maxOrderSize`);
  }
  assertHost(broker.id, `https://${broker.host}`, 'live');
}

/**
 * Put a broker behind the trader's limits. Refuses a live broker without live: true and its limits, and an on-chain broker
 * without allowedMints, then checks every
 * order: kill switch, allowed instruments, order size and value, position after the order (open orders
 * included), shorting, daily loss and order count, and the trader's confirmation. Placing twice with the same
 * `clientOrderId` returns the first order instead of sending another.
 */
export function guard(broker: Broker, options: GuardOptions): GuardedBroker {
  checkEnvironment(broker, options);
  const allowed = checkLimits(options);
  const clock = options.clock ?? systemClock;
  const limits: GuardLimits = { ...options, instruments: allowed.map((i) => i.symbol) };
  let statePromise: Promise<GuardState> | undefined;
  const state = () =>
    (statePromise ??= (async () => new GuardState(options.stateDir === false ? undefined : (options.stateDir ?? (await defaultStateDir()))))());

  const emit = async (event: Omit<GuardEvent, 'time' | 'broker'>) => {
    const full: GuardEvent = { time: clock.now(), broker: broker.id, ...event };
    options.onEvent?.(full);
    await (await state()).journal(full);
  };

  const refuse = async (reason: RefusalReason, message: string, order?: NormalizedOrder): Promise<never> => {
    await emit({ action: 'refused', reason, message, ...(order ? { clientOrderId: order.clientOrderId } : {}) });
    throw new OrderRefusedError(`${broker.id}: ${message}`, { provider: broker.id, reason });
  };

  /** Today's counters, started from the broker's own day-start equity when it has one. */
  const today = async (account: Account): Promise<DayState> => {
    const s = await state();
    const day = utcDay(clock.now());
    const saved = await s.day(broker.id);
    if (saved?.day === day) return saved;
    const fresh = { day, startEquity: account.dayStartEquity ?? account.equity, orders: 0 };
    await s.setDay(broker.id, fresh);
    return fresh;
  };

  const checkOrder = async (order: NormalizedOrder, price: number, multiplier: number): Promise<{ size: number; notional: number }> => {
    const size = order.size ?? order.notional! / price;
    const notional = order.notional ?? size * price * multiplier;
    if (notional > options.maxOrderNotional) await refuse('notional', `order value ${round(notional)} ${order.instrument.quote} is over the limit of ${options.maxOrderNotional}`, order);
    if (options.maxOrderSize !== undefined && size > options.maxOrderSize) await refuse('size', `order size ${size} is over the limit of ${options.maxOrderSize}`, order);
    return { size, notional };
  };

  const checkPosition = async (order: NormalizedOrder, size: number, price: number, positions: Position[], open: Order[], multiplier: number) => {
    const before = positions.filter((p) => sameHolding(p.instrument, order.instrument)).reduce((a, p) => a + p.size, 0);
    const after = before + signed(order.side, size);
    const exposure = Math.abs(after + signed(order.side, pendingSize(open, order.instrument, order.side, price)));
    const growing = Math.abs(after) > Math.abs(before) + 1e-12;
    const shortable = options.allowShort === true && order.instrument.assetClass !== 'crypto';
    if (after < -1e-12 && !shortable) await refuse('short', `selling ${size} would go short (holding ${before}); shorting is off`, order);
    if (growing && options.maxPosition !== undefined && exposure > options.maxPosition) await refuse('position', `position would reach ${round(exposure)}, over the limit of ${options.maxPosition}`, order);
    if (growing && options.maxPositionNotional !== undefined && exposure * price * multiplier > options.maxPositionNotional) {
      await refuse('position', `position value would reach ${round(exposure * price * multiplier)}, over the limit of ${options.maxPositionNotional}`, order);
    }
    return { before, after, growing };
  };

  const checkDay = async (order: NormalizedOrder, account: Account, growing: boolean) => {
    const day = await today(account);
    const dayPnl = account.equity - day.startEquity;
    if (options.dailyLossLimit !== undefined && growing && -dayPnl >= options.dailyLossLimit) {
      await refuse('daily_loss', `the day's loss (${round(-dayPnl)} ${account.currency}) reached the limit of ${options.dailyLossLimit}: only orders that reduce a position are allowed`, order);
    }
    if (options.maxOrdersPerDay !== undefined && day.orders >= options.maxOrdersPerDay) await refuse('daily_orders', `already ${day.orders} orders today, the limit is ${options.maxOrdersPerDay}`, order);
    return { dayPnl, day };
  };

  /** Mints and caps of an on-chain swap: both mints allowed, slippage within the trader's cap. */
  const withSwapCaps = async (order: NormalizedOrder, request: OrderRequest): Promise<NormalizedOrder> => {
    if (!order.swap) return order;
    const mints = options.allowedMints ?? [];
    for (const mint of [order.swap.inputMint, order.swap.outputMint]) if (!mints.includes(mint)) await refuse('mint', `token ${mint} is not in the allowed mints`, order);
    const cap = options.maxSlippageBps ?? SWAP_DEFAULTS.maxSlippageBps;
    const slippage = request.slippageBps ?? cap;
    if (!(Number.isInteger(slippage) && slippage >= 0)) throw new InvalidArgumentError('slippageBps must be a whole number of basis points');
    if (slippage > cap) await refuse('slippage', `slippage ${slippage} bps is over the limit of ${cap} bps`, order);
    const swap = {
      ...order.swap,
      slippageBps: slippage,
      maxPriorityFeeLamports: options.maxPriorityFeeLamports ?? SWAP_DEFAULTS.maxPriorityFeeLamports,
      maxPriceImpactBps: options.maxPriceImpactBps ?? SWAP_DEFAULTS.maxPriceImpactBps,
    };
    return { ...order, swap };
  };

  /** Run a broker call; a refusal from the broker itself (simulation, route checks) is journaled like the guard's own. */
  const brokerCall = async <T>(order: NormalizedOrder, call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      if (error instanceof OrderRefusedError) await emit({ action: 'refused', reason: error.reason, message: error.message, clientOrderId: order.clientOrderId });
      throw error;
    }
  };

  const propose = async (request: OrderRequest): Promise<{ proposal: OrderProposal; day: DayState } | { existing: Order }> => {
    if (await (await state()).killed()) await refuse('kill_switch', 'the kill switch is on: no new orders until it is released (resume(), or tickwire resume)');
    const normalized = broker.normalize(request);
    if (!allowed.some((i) => i.symbol === normalized.instrument.symbol)) await refuse('instrument', `${normalized.instrument.symbol} is not in the allowed instruments (${limits.instruments.join(', ')})`, normalized);
    const order = await withSwapCaps(normalized, request);
    if (request.clientOrderId !== undefined) {
      const existing = await broker.getOrder({ clientOrderId: order.clientOrderId, instrument: order.instrument });
      if (existing) return { existing };
    }
    const quote = order.limitPrice === undefined ? await broker.quote(order.instrument).catch(() => undefined) : undefined;
    const price = referencePrice(order, quote);
    if (price === undefined) return refuse('price_unknown', `no price for ${order.instrument.symbol}: cannot check the order's value`, order);
    const multiplier = order.instrument.assetClass === 'future' && broker.contractMultiplier ? await broker.contractMultiplier(order.instrument) : 1;
    if (!(Number.isFinite(multiplier) && multiplier > 0)) return refuse('price_unknown', `no contract multiplier for ${order.instrument.symbol}: cannot check the order's value`, order);
    const { size, notional } = await checkOrder(order, price, multiplier);
    const [positions, open, account] = await Promise.all([broker.getPositions(), broker.listOrders({ status: 'open', instruments: [order.instrument] }), broker.getAccount()]);
    const position = await checkPosition(order, size, price, positions, open, multiplier);
    const { dayPnl, day } = await checkDay(order, account, position.growing);
    const proposal: OrderProposal = { broker: broker.id, environment: broker.environment, order, price, size, notional, multiplier, position: { before: position.before, after: position.after }, dayPnl };
    return { proposal, day };
  };

  const self: GuardedBroker = {
    broker,
    limits,
    async preview(request) {
      const p = await propose(request);
      if ('existing' in p) throw new InvalidArgumentError(`${broker.id}: order ${p.existing.clientOrderId} already exists (${p.existing.status})`);
      return p.proposal;
    },
    async placeOrder(request) {
      const p = await propose(request);
      if ('existing' in p) {
        await emit({ action: 'existing', clientOrderId: p.existing.clientOrderId, orderId: p.existing.id });
        return { status: 'existing', order: p.existing };
      }
      const { proposal, day } = p;
      if (options.confirm && !(await options.confirm(proposal))) await refuse('not_confirmed', 'the order was not confirmed', proposal.order);
      if (options.dryRun) {
        if (broker.testOrder) await brokerCall(proposal.order, () => broker.testOrder!(proposal.order));
        await emit({ action: 'dry_run', clientOrderId: proposal.order.clientOrderId, proposal });
        return { status: 'dry_run', proposal };
      }
      // Count the order before sending it: a crash after the send must not free a slot.
      await (await state()).setDay(broker.id, { ...day, orders: day.orders + 1 });
      const order = await brokerCall(proposal.order, () => broker.placeOrder(proposal.order));
      await emit({ action: 'placed', clientOrderId: order.clientOrderId, orderId: order.id, proposal });
      return { status: 'placed', order, proposal };
    },
    async kill(reason = 'kill switch') {
      await (await state()).setKilled(reason, clock.now());
      await emit({ action: 'kill', message: reason });
      return { canceled: await broker.cancelAll() };
    },
    async resume() {
      await (await state()).setKilled(undefined, clock.now());
      await emit({ action: 'resume' });
    },
    async killed() {
      return (await state()).killed();
    },
  };
  return self;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}
