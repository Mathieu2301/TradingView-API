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

export interface Fill {
  time: number;
  side: 'buy' | 'sell';
  quantity: number;
  /** Execution price, slippage included. */
  price: number;
  fee: number;
}

/** A round trip: from a flat position to a long position and back to flat. */
export interface RoundTrip {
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
  fills: Fill[];
  trades: RoundTrip[];
  /** Equity at each candle close (after that candle's fills). */
  equity: EquityPoint[];
  /** Orders placed on the last candle, which had no next candle to fill on. */
  unfilledOrders: number;
}

type Order = { side: 'buy' | 'sell'; quantity?: number };

const EPS = 1e-12;

/**
 * Event-driven backtest on candles, long only. The strategy runs after each candle closes;
 * its orders fill at the next candle's open, so it can never trade on prices it has not seen yet.
 */
export function backtest(options: BacktestOptions): BacktestResult {
  const { candles, strategy } = options;
  const initialCash = options.initialCash ?? 10_000;
  const feeRate = options.feeRate ?? 0.001;
  const slippage = options.slippage ?? 0.0005;
  const closeAtEnd = options.closeAtEnd ?? true;
  if (!(initialCash > 0)) throw new InvalidArgumentError('backtest: initialCash must be positive');
  if (!(feeRate >= 0 && feeRate < 1)) throw new InvalidArgumentError('backtest: feeRate must be in [0, 1)');
  if (!(slippage >= 0 && slippage < 1)) throw new InvalidArgumentError('backtest: slippage must be in [0, 1)');
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    if (![c.time, c.open, c.high, c.low, c.close].every(Number.isFinite) || c.open <= 0 || c.close <= 0) {
      throw new InvalidArgumentError(`backtest: invalid candle at index ${i}`);
    }
    if (i > 0 && c.time <= candles[i - 1]!.time) throw new InvalidArgumentError(`backtest: candles must be in strictly ascending time order (index ${i})`);
  }

  let cash = initialCash;
  let position = 0;
  let pending: Order[] = [];
  let totalFees = 0;
  let exposed = 0;
  const fills: Fill[] = [];
  const trades: RoundTrip[] = [];
  const equity: EquityPoint[] = [];
  let open: { entryTime: number; qty: number; cost: number; bought: number; boughtValue: number; sold: number; soldValue: number; realized: number } | null = null;

  const execute = (order: Order, time: number, basePrice: number) => {
    if (order.side === 'buy') {
      const price = basePrice * (1 + slippage);
      const affordable = cash / (price * (1 + feeRate));
      const qty = Math.min(order.quantity ?? affordable, affordable);
      if (!(qty > EPS)) return;
      const notional = qty * price;
      const fee = notional * feeRate;
      cash = Math.max(0, cash - notional - fee);
      position += qty;
      totalFees += fee;
      fills.push({ time, side: 'buy', quantity: qty, price, fee });
      open ??= { entryTime: time, qty: 0, cost: 0, bought: 0, boughtValue: 0, sold: 0, soldValue: 0, realized: 0 };
      open.qty += qty;
      open.cost += notional + fee;
      open.bought += qty;
      open.boughtValue += notional;
    } else {
      const qty = Math.min(order.quantity ?? position, position);
      if (!(qty > EPS) || !open) return;
      const price = basePrice * (1 - slippage);
      const notional = qty * price;
      const fee = notional * feeRate;
      cash += notional - fee;
      totalFees += fee;
      fills.push({ time, side: 'sell', quantity: qty, price, fee });
      const costShare = open.cost * (qty / open.qty);
      open.realized += notional - fee - costShare;
      open.cost -= costShare;
      open.qty -= qty;
      open.sold += qty;
      open.soldValue += notional;
      position -= qty;
      if (position <= EPS * Math.max(1, open.bought)) {
        position = 0;
        const entryCost = open.boughtValue * (1 + feeRate);
        trades.push({
          entryTime: open.entryTime,
          exitTime: time,
          entryPrice: open.boughtValue / open.bought,
          exitPrice: open.soldValue / open.sold,
          quantity: open.bought,
          pnl: open.realized,
          return: entryCost > 0 ? open.realized / entryCost : 0,
        });
        open = null;
      }
    }
  };

  for (let i = 0; i < candles.length; i++) {
    const candle = candles[i]!;
    const orders = pending;
    pending = [];
    for (const order of orders) execute(order, candle.time, candle.open);

    const last = i === candles.length - 1;
    const ctx: StrategyContext = {
      candle,
      index: i,
      position,
      cash,
      equity: cash + position * candle.close,
      lookback: (n) => candles.slice(Math.max(0, i + 1 - Math.max(0, Math.floor(n))), i + 1),
      buy: (quantity) => {
        if (quantity !== undefined && !(quantity > 0)) throw new InvalidArgumentError('buy: quantity must be positive');
        pending.push(quantity === undefined ? { side: 'buy' } : { side: 'buy', quantity });
      },
      sell: (quantity) => {
        if (quantity !== undefined && !(quantity > 0)) throw new InvalidArgumentError('sell: quantity must be positive');
        pending.push(quantity === undefined ? { side: 'sell' } : { side: 'sell', quantity });
      },
    };
    strategy(ctx);

    if (last && closeAtEnd && position > 0) execute({ side: 'sell' }, candle.time, candle.close);
    if (position > 0) exposed++;
    equity.push({ time: candle.time, equity: cash + position * candle.close });
  }

  const finalEquity = equity.length > 0 ? equity[equity.length - 1]!.equity : initialCash;
  return {
    metrics: {
      initialCash,
      finalEquity,
      totalReturn: finalEquity / initialCash - 1,
      maxDrawdown: maxDrawdown([initialCash, ...equity.map((p) => p.equity)]),
      sharpe: sharpe([initialCash, ...equity.map((p) => p.equity)], options.periodsPerYear ?? inferPeriodsPerYear(candles)),
      winRate: trades.length > 0 ? trades.filter((t) => t.pnl > 0).length / trades.length : 0,
      trades: trades.length,
      totalFees,
      exposure: candles.length > 0 ? exposed / candles.length : 0,
    },
    fills,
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
