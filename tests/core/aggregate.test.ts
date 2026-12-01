import { describe, expect, it } from 'vitest';
import { CandleBuilder, candlesFromTrades, InvalidArgumentError, periodStart } from '../../src/index.js';

const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);

describe('periodStart', () => {
  it('aligns on UTC boundaries', () => {
    expect(periodStart(T0 + 59_999, '1m')).toBe(T0);
    expect(periodStart(T0 + 60_000, '1m')).toBe(T0 + 60_000);
    expect(periodStart(T0 + 3_599_000, '1h')).toBe(T0);
    expect(periodStart(T0, '1d')).toBe(Date.UTC(2026, 10, 30));
  });

  it('starts weeks on Monday', () => {
    // 2026-11-30 is a Monday
    expect(periodStart(Date.UTC(2026, 11, 3, 9), '1w')).toBe(Date.UTC(2026, 10, 30));
    expect(new Date(periodStart(Date.UTC(2026, 11, 6, 23), '1w')).getUTCDay()).toBe(1);
  });

  it('refuses months', () => {
    expect(() => periodStart(T0, '1M')).toThrow(InvalidArgumentError);
  });
});

describe('CandleBuilder', () => {
  it('builds OHLCV and closes a period when the next one starts', () => {
    const b = new CandleBuilder('1m');
    expect(b.update({ time: T0 + 1000, price: 10, size: 1 })).toEqual([
      { time: T0, open: 10, high: 10, low: 10, close: 10, volume: 1, closed: false },
    ]);
    b.update({ time: T0 + 2000, price: 12, size: 2 });
    b.update({ time: T0 + 3000, price: 9, size: 0.5 });
    const out = b.update({ time: T0 + 61_000, price: 11, size: 1 });
    expect(out).toEqual([
      { time: T0, open: 10, high: 12, low: 9, close: 9, volume: 3.5, closed: true },
      { time: T0 + 60_000, open: 11, high: 11, low: 11, close: 11, volume: 1, closed: false },
    ]);
  });

  it('ignores late trades from a closed period', () => {
    const b = new CandleBuilder('1m');
    b.update({ time: T0 + 61_000, price: 11, size: 1 });
    expect(b.update({ time: T0 + 1000, price: 99, size: 1 })).toEqual([]);
  });

  it('flushes an idle period', () => {
    const b = new CandleBuilder('1m');
    b.update({ time: T0, price: 1, size: 1 });
    expect(b.flush(T0 + 59_000)).toEqual([]);
    expect(b.flush(T0 + 60_000)).toEqual([{ time: T0, open: 1, high: 1, low: 1, close: 1, volume: 1, closed: true }]);
    expect(b.flush(T0 + 120_000)).toEqual([]);
  });

  it('batch: one candle per active period, last one open', () => {
    const trades = [
      { time: T0, price: 1, size: 1 },
      { time: T0 + 30_000, price: 2, size: 1 },
      { time: T0 + 180_000, price: 3, size: 1 },
    ];
    const candles = candlesFromTrades(trades, '1m');
    expect(candles.map((c) => [c.time - T0, c.open, c.close, c.closed])).toEqual([
      [0, 1, 2, true],
      [180_000, 3, 3, false],
    ]);
  });
});
