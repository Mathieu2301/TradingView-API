import { InvalidArgumentError } from '../core/errors.js';
import type { Candle } from '../core/types.js';

export interface StrategyContext {
  /** The candle that just closed. */
  readonly candle: Candle;
  /** Index of `candle` in the input. */
  readonly index: number;
  /** Units currently held (long only, never negative). */
  readonly position: number;
  readonly cash: number;
  /** Cash plus position valued at the current close. */
  readonly equity: number;
  /** The last `n` closed candles, oldest first, ending with the current one. Never includes future candles. */
  lookback(n: number): readonly Candle[];
  /**
   * Market buy, filled at the next candle's open (plus slippage and fees).
   * Without `quantity`, spends all the cash available at fill time.
   */
  buy(quantity?: number): void;
  /** Market sell, filled at the next candle's open. Without `quantity`, sells the whole position. */
  sell(quantity?: number): void;
}

export type Strategy = (ctx: StrategyContext) => void;

export interface BacktestOptions {
  /** Closed candles in ascending time order. */
  candles: readonly Candle[];
  strategy: Strategy;
  /** Starting cash (default 10 000). */
  initialCash?: number;
  /** Fee as a fraction of each fill's notional value (default 0.001 = 0.1 %). */
  feeRate?: number;
  /** Adverse price move applied to each fill, as a fraction (default 0.0005 = 0.05 %). */
  slippage?: number;
  /**
   * Periods per year, used to annualize the Sharpe ratio. Default: inferred from the median spacing of
   * the candles over a 365-day year (right for crypto; use 252 for daily stock candles).
   */
  periodsPerYear?: number;
  /** Close any open position at the last candle's close (default true). */
  closeAtEnd?: boolean;
}

export interface BacktestFill {
  time: number;
  side: 'buy' | 'sell';
  quantity: number;
  /** Execution price, slippage included. */
  price: number;
  fee: number;
}

/** A round trip: from a flat position to a long position and back to flat. */
export interface BacktestRoundTrip {
  entryTime: number;
  exitTime: number;
  /** Average entry price (slippage included). */
  entryPrice: number;
  /** Average exit price (slippage included). */
  exitPrice: number;
  quantity: number;
  /** Profit after fees. */
  pnl: number;
  /** `pnl` relative to the cost of entry (fees included). */
  return: number;
}

export interface EquityPoint {
  time: number;
  equity: number;
}

export interface BacktestMetrics {
  initialCash: number;
  finalEquity: number;
  /** finalEquity / initialCash - 1. */
  totalReturn: number;
  /** Largest peak-to-trough fall of equity, as a positive fraction (0.25 = -25 %). */
  maxDrawdown: number;
  /** Annualized Sharpe ratio of per-candle returns (risk-free rate 0). */
  sharpe: number;
  /** Share of round trips with a positive profit (0 when there is none). */
  winRate: number;
  /** Number of completed round trips. */
  trades: number;
  totalFees: number;
  /** Share of candles ending with an open position. */
  exposure: number;
}

export interface BacktestResult {
  metrics: BacktestMetrics;
  fills: BacktestFill[];
  trades: BacktestRoundTrip[];
  /** Equity at each candle close (after that candle's fills). */
  equity: EquityPoint[];
  /** Orders placed on the last candle, which had no next candle to fill on. */
  unfilledOrders: number;
}

type Order = { side: 'buy' | 'sell'; quantity?: number };

const EPS = 1e-12;

interface Settings {
  initialCash: number;
  feeRate: number;
  slippage: number;
  closeAtEnd: boolean;
}

function settings(options: BacktestOptions): Settings {
  const s = {
    initialCash: options.initialCash ?? 10_000,
    feeRate: options.feeRate ?? 0.001,
    slippage: options.slippage ?? 0.0005,
    closeAtEnd: options.closeAtEnd ?? true,
  };
  if (!(s.initialCash > 0)) throw new InvalidArgumentError('backtest: initialCash must be positive');
  if (!(s.feeRate >= 0 && s.feeRate < 1)) throw new InvalidArgumentError('backtest: feeRate must be in [0, 1)');
  if (!(s.slippage >= 0 && s.slippage < 1)) throw new InvalidArgumentError('backtest: slippage must be in [0, 1)');
  return s;
}

function validateCandles(candles: readonly Candle[]): void {
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    if (![c.time, c.open, c.high, c.low, c.close].every(Number.isFinite) || c.open <= 0 || c.close <= 0) {
      throw new InvalidArgumentError(`backtest: invalid candle at index ${i}`);
    }
    if (i > 0 && c.time <= candles[i - 1]!.time) {
      throw new InvalidArgumentError(`backtest: candles must be in strictly ascending time order (index ${i})`);
    }
  }
}

interface OpenTrade {
  entryTime: number;
  /** Units still held. */
  qty: number;
  /** Cost basis of the units still held, fees included. */
  cost: number;
  bought: number;
  boughtValue: number;
  sold: number;
  soldValue: number;
  realized: number;
}

/** Cash, position, fills and round trips of a long-only account. */
class Account {
  cash: number;
  position = 0;
  totalFees = 0;
  readonly fills: BacktestFill[] = [];
  readonly trades: BacktestRoundTrip[] = [];
  private open: OpenTrade | null = null;

  constructor(private readonly s: Settings) {
    this.cash = s.initialCash;
  }

  execute(order: Order, time: number, basePrice: number): void {
    if (order.side === 'buy') this.buy(time, basePrice, order.quantity);
    else this.sell(time, basePrice, order.quantity);
  }

  private buy(time: number, basePrice: number, quantity?: number): void {
    const price = basePrice * (1 + this.s.slippage);
    const affordable = this.cash / (price * (1 + this.s.feeRate));
    const qty = Math.min(quantity ?? affordable, affordable);
    if (!(qty > EPS)) return;
    const notional = qty * price;
    const fee = notional * this.s.feeRate;
    this.cash = Math.max(0, this.cash - notional - fee);
    this.position += qty;
    this.totalFees += fee;
    this.fills.push({ time, side: 'buy', quantity: qty, price, fee });
    const open = (this.open ??= { entryTime: time, qty: 0, cost: 0, bought: 0, boughtValue: 0, sold: 0, soldValue: 0, realized: 0 });
    open.qty += qty;
    open.cost += notional + fee;
    open.bought += qty;
    open.boughtValue += notional;
  }

  private sell(time: number, basePrice: number, quantity?: number): void {
    const open = this.open;
    const qty = Math.min(quantity ?? this.position, this.position);
    if (!(qty > EPS) || !open) return;
    const price = basePrice * (1 - this.s.slippage);
    const notional = qty * price;
    const fee = notional * this.s.feeRate;
    this.cash += notional - fee;
    this.totalFees += fee;
    this.fills.push({ time, side: 'sell', quantity: qty, price, fee });
    const costShare = open.cost * (qty / open.qty);
    open.realized += notional - fee - costShare;
    open.cost -= costShare;
    open.qty -= qty;
    open.sold += qty;
    open.soldValue += notional;
    this.position -= qty;
    if (this.position <= EPS * Math.max(1, open.bought)) this.closeTrade(open, time);
  }

  private closeTrade(open: OpenTrade, time: number): void {
    this.position = 0;
    const entryCost = open.boughtValue * (1 + this.s.feeRate);
    this.trades.push({
      entryTime: open.entryTime,
      exitTime: time,
      entryPrice: open.boughtValue / open.bought,
      exitPrice: open.soldValue / open.sold,
      quantity: open.bought,
      pnl: open.realized,
      return: entryCost > 0 ? open.realized / entryCost : 0,
    });
    this.open = null;
  }
}

function order(side: Order['side'], quantity: number | undefined): Order {
  if (quantity === undefined) return { side };
  if (!(quantity > 0)) throw new InvalidArgumentError(`${side}: quantity must be positive`);
  return { side, quantity };
}

/**
 * Event-driven backtest on candles, long only. The strategy runs after each candle closes;
 * its orders fill at the next candle's open, so it can never trade on prices it has not seen yet.
 */
export function backtest(options: BacktestOptions): BacktestResult {
  const { candles, strategy } = options;
  const s = settings(options);
  validateCandles(candles);

  const account = new Account(s);
  const equity: EquityPoint[] = [];
  let pending: Order[] = [];
  let exposed = 0;

  for (let i = 0; i < candles.length; i++) {
    const candle = candles[i]!;
    const due = pending;
    pending = [];
    for (const o of due) account.execute(o, candle.time, candle.open);

    strategy({
      candle,
      index: i,
      position: account.position,
      cash: account.cash,
      equity: account.cash + account.position * candle.close,
      lookback: (n) => candles.slice(Math.max(0, i + 1 - Math.max(0, Math.floor(n))), i + 1),
      buy: (quantity) => void pending.push(order('buy', quantity)),
      sell: (quantity) => void pending.push(order('sell', quantity)),
    });

    if (i === candles.length - 1 && s.closeAtEnd) account.execute({ side: 'sell' }, candle.time, candle.close);
    if (account.position > 0) exposed++;
    equity.push({ time: candle.time, equity: account.cash + account.position * candle.close });
  }

  const curve = [s.initialCash, ...equity.map((p) => p.equity)];
  const finalEquity = curve[curve.length - 1]!;
  const { trades } = account;
  return {
    metrics: {
      initialCash: s.initialCash,
      finalEquity,
      totalReturn: finalEquity / s.initialCash - 1,
      maxDrawdown: maxDrawdown(curve),
      sharpe: sharpe(curve, options.periodsPerYear ?? inferPeriodsPerYear(candles)),
      winRate: trades.length > 0 ? trades.filter((t) => t.pnl > 0).length / trades.length : 0,
      trades: trades.length,
      totalFees: account.totalFees,
      exposure: candles.length > 0 ? exposed / candles.length : 0,
    },
    fills: account.fills,
    trades,
    equity,
    unfilledOrders: pending.length,
  };
}

/** Largest peak-to-trough fall, as a positive fraction. */
export function maxDrawdown(equity: readonly number[]): number {
  let peak = -Infinity;
  let worst = 0;
  for (const e of equity) {
    if (e > peak) peak = e;
    if (peak > 0) worst = Math.max(worst, 1 - e / peak);
  }
  return worst;
}

/** Annualized Sharpe ratio of the simple returns of an equity series (risk-free rate 0, sample deviation). */
export function sharpe(equity: readonly number[], periodsPerYear: number): number {
  const returns: number[] = [];
  for (let i = 1; i < equity.length; i++) {
    const prev = equity[i - 1]!;
    if (prev > 0) returns.push(equity[i]! / prev - 1);
  }
  if (returns.length < 2) return 0;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1);
  const sd = Math.sqrt(variance);
  return sd > 1e-15 ? (mean / sd) * Math.sqrt(periodsPerYear) : 0;
}

function inferPeriodsPerYear(candles: readonly Candle[]): number {
  if (candles.length < 2) return 365;
  const gaps: number[] = [];
  for (let i = 1; i < candles.length; i++) gaps.push(candles[i]!.time - candles[i - 1]!.time);
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)]!;
  return (365 * 86_400_000) / median;
}
