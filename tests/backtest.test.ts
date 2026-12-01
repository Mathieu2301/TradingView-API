import { describe, expect, it } from 'vitest';
import { backtest, InvalidArgumentError, maxDrawdown, SMA, sharpe, type Candle } from '../src/index.js';
import { fixture } from './helpers.js';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);

/** Candles where open and close are given; high/low wrap them. */
function series(rows: [open: number, close: number][]): Candle[] {
  return rows.map(([open, close], i) => ({
    time: T0 + i * DAY,
    open,
    close,
    high: Math.max(open, close) + 1,
    low: Math.min(open, close) - 1,
    volume: 100,
    closed: true,
  }));
}

const real: Candle[] = fixture<unknown[][]>('binance/klines-1h.json').map((r) => ({
  time: r[0] as number,
  open: Number(r[1]),
  high: Number(r[2]),
  low: Number(r[3]),
  close: Number(r[4]),
  volume: Number(r[5]),
  closed: true,
}));

describe('backtest', () => {
  it('fills orders at the next open, never on the signal candle', () => {
    const candles = series([
      [100, 100],
      [110, 120],
      [130, 140],
      [150, 160],
    ]);
    const result = backtest({
      candles,
      initialCash: 1000,
      feeRate: 0,
      slippage: 0,
      strategy: (ctx) => {
        if (ctx.index === 0) ctx.buy();
        if (ctx.index === 1) ctx.sell();
      },
    });
    expect(result.fills.map((f) => [f.side, f.price, f.time])).toEqual([
      ['buy', 110, candles[1]!.time],
      ['sell', 130, candles[2]!.time],
    ]);
    expect(result.metrics.finalEquity).toBeCloseTo((1000 / 110) * 130, 9);
    expect(result.metrics.trades).toBe(1);
    expect(result.metrics.winRate).toBe(1);
  });

  it('applies fees and slippage on both sides', () => {
    const candles = series([
      [100, 100],
      [100, 100],
      [100, 100],
    ]);
    const result = backtest({
      candles,
      initialCash: 1000,
      feeRate: 0.01,
      slippage: 0.02,
      strategy: (ctx) => {
        if (ctx.index === 0) ctx.buy();
        if (ctx.index === 1) ctx.sell();
      },
    });
    const buyPrice = 102;
    const qty = 1000 / (buyPrice * 1.01);
    const sellPrice = 98;
    const proceeds = qty * sellPrice * 0.99;
    expect(result.fills[0]).toMatchObject({ price: buyPrice });
    expect(result.fills[0]!.quantity).toBeCloseTo(qty, 9);
    expect(result.fills[1]!.price).toBe(sellPrice);
    expect(result.metrics.finalEquity).toBeCloseTo(proceeds, 9);
    expect(result.metrics.totalFees).toBeCloseTo(qty * buyPrice * 0.01 + qty * sellPrice * 0.01, 9);
    expect(result.trades[0]!.pnl).toBeCloseTo(proceeds - 1000, 9);
    expect(result.metrics.winRate).toBe(0);
  });

  it('never buys more than the cash allows and never sells more than held', () => {
    const candles = series([
      [10, 10],
      [10, 10],
      [10, 10],
      [10, 10],
    ]);
    const result = backtest({
      candles,
      initialCash: 100,
      feeRate: 0,
      slippage: 0,
      strategy: (ctx) => {
        if (ctx.index === 0) ctx.buy(1000);
        if (ctx.index === 1) ctx.sell(5000);
        if (ctx.index === 2) ctx.sell();
      },
    });
    expect(result.fills).toHaveLength(2);
    expect(result.fills[0]!.quantity).toBe(10);
    expect(result.fills[1]!.quantity).toBe(10);
  });

  it('supports partial exits within one round trip', () => {
    const candles = series([
      [100, 100],
      [100, 100],
      [120, 120],
      [140, 140],
      [140, 140],
    ]);
    const result = backtest({
      candles,
      initialCash: 1000,
      feeRate: 0,
      slippage: 0,
      strategy: (ctx) => {
        if (ctx.index === 0) ctx.buy(10);
        if (ctx.index === 1) ctx.sell(4);
        if (ctx.index === 2) ctx.sell();
      },
    });
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]).toMatchObject({ quantity: 10, entryPrice: 100, exitPrice: (4 * 120 + 6 * 140) / 10, pnl: 4 * 20 + 6 * 40 });
  });

  it('closes an open position at the end, and reports orders left unfilled', () => {
    const candles = series([
      [100, 100],
      [100, 150],
    ]);
    const result = backtest({
      candles,
      initialCash: 1000,
      feeRate: 0,
      slippage: 0,
      strategy: (ctx) => {
        if (ctx.index === 0) ctx.buy();
        if (ctx.index === 1) ctx.buy();
      },
    });
    expect(result.unfilledOrders).toBe(1);
    expect(result.fills.at(-1)).toMatchObject({ side: 'sell', price: 150 });
    expect(result.metrics.totalReturn).toBeCloseTo(0.5, 12);
    const kept = backtest({ candles, initialCash: 1000, feeRate: 0, slippage: 0, closeAtEnd: false, strategy: (ctx) => ctx.index === 0 && ctx.buy() });
    expect(kept.metrics.trades).toBe(0);
    expect(kept.metrics.finalEquity).toBeCloseTo(1500, 9);
  });

  it('cannot see the future: lookback ends at the current candle', () => {
    const seen: number[][] = [];
    backtest({
      candles: real,
      strategy: (ctx) => {
        const window = ctx.lookback(3);
        expect(window.at(-1)).toBe(ctx.candle);
        expect(window.every((c) => c.time <= ctx.candle.time)).toBe(true);
        if (ctx.index < 3) seen.push(window.map((c) => c.time));
      },
    });
    expect(seen[0]).toEqual([real[0]!.time]);
    expect(seen[2]).toEqual([real[0]!.time, real[1]!.time, real[2]!.time]);
  });

  it('results do not change when future candles are altered (no look-ahead)', () => {
    const strategy = () => {
      const fast = new SMA(3);
      const slow = new SMA(8);
      return (ctx: Parameters<Parameters<typeof backtest>[0]['strategy']>[0]) => {
        const f = fast.next(ctx.candle.close);
        const s = slow.next(ctx.candle.close);
        if (f === undefined || s === undefined) return;
        if (f > s && ctx.position === 0) ctx.buy();
        if (f < s && ctx.position > 0) ctx.sell();
      };
    };
    const cut = 30;
    const a = backtest({ candles: real, strategy: strategy(), closeAtEnd: false });
    const altered = real.map((c, i) => (i <= cut ? c : { ...c, open: c.open * 3, high: c.high * 3, low: c.low * 3, close: c.close * 3 }));
    const b = backtest({ candles: altered, strategy: strategy(), closeAtEnd: false });
    // Everything up to the cut (equity at each close, fills before the cut) is identical.
    expect(b.equity.slice(0, cut + 1)).toEqual(a.equity.slice(0, cut + 1));
    expect(b.fills.filter((f) => f.time <= real[cut]!.time)).toEqual(a.fills.filter((f) => f.time <= real[cut]!.time));
  });

  it('buy and hold equals the price move minus costs', () => {
    const result = backtest({ candles: real, initialCash: 10_000, feeRate: 0.001, slippage: 0, strategy: (ctx) => ctx.index === 0 && ctx.buy() });
    const qty = 10_000 / (real[1]!.open * 1.001);
    const expected = qty * real.at(-1)!.close * 0.999;
    expect(result.metrics.finalEquity).toBeCloseTo(expected, 6);
    expect(result.metrics.exposure).toBeCloseTo((real.length - 2) / real.length, 12);
  });

  it('a strategy that never trades keeps its cash', () => {
    const result = backtest({ candles: real, strategy: () => {} });
    expect(result.metrics).toMatchObject({ finalEquity: 10_000, totalReturn: 0, maxDrawdown: 0, sharpe: 0, trades: 0, winRate: 0, totalFees: 0, exposure: 0 });
    expect(result.equity).toHaveLength(real.length);
  });

  it('validates its inputs', () => {
    const candles = series([[1, 1], [1, 1]]);
    expect(() => backtest({ candles, strategy: () => {}, initialCash: 0 })).toThrow(InvalidArgumentError);
    expect(() => backtest({ candles, strategy: () => {}, feeRate: 1 })).toThrow(InvalidArgumentError);
    expect(() => backtest({ candles: [candles[1]!, candles[0]!], strategy: () => {} })).toThrow(/ascending/);
    expect(() => backtest({ candles: [{ ...candles[0]!, close: NaN }], strategy: () => {} })).toThrow(/invalid candle/);
    expect(() => backtest({ candles, strategy: (ctx) => ctx.buy(-1) })).toThrow(InvalidArgumentError);
  });
});

describe('metrics', () => {
  it('maxDrawdown finds the deepest peak-to-trough fall', () => {
    expect(maxDrawdown([100, 120, 90, 130, 65, 140])).toBeCloseTo(0.5, 12);
    expect(maxDrawdown([1, 2, 3])).toBe(0);
    expect(maxDrawdown([])).toBe(0);
  });

  it('sharpe annualizes the mean/sd of returns', () => {
    // returns: +10 %, -10 %, +10 %
    const eq = [100, 110, 99, 108.9];
    const r = [0.1, -0.1, 0.1];
    const mean = 0.1 / 3;
    const sd = Math.sqrt(r.reduce((a, x) => a + (x - mean) ** 2, 0) / 2);
    expect(sharpe(eq, 252)).toBeCloseTo((mean / sd) * Math.sqrt(252), 9);
    expect(sharpe([100, 100, 100], 252)).toBe(0);
    expect(sharpe([100], 252)).toBe(0);
  });

  it('infers periods per year from candle spacing', () => {
    const hourly = backtest({ candles: real, strategy: (ctx) => ctx.index === 0 && ctx.buy(), slippage: 0, feeRate: 0, closeAtEnd: false });
    const explicit = backtest({ candles: real, strategy: (ctx) => ctx.index === 0 && ctx.buy(), slippage: 0, feeRate: 0, closeAtEnd: false, periodsPerYear: 8760 });
    expect(hourly.metrics.sharpe).toBeCloseTo(explicit.metrics.sharpe, 12);
  });
});
