import { describe, expect, it } from 'vitest';
import {
  ATR,
  atr,
  bollinger,
  BollingerBands,
  EMA,
  ema,
  InvalidArgumentError,
  MACD,
  macd,
  RSI,
  rsi,
  SMA,
  sma,
  VWAP,
  vwap,
  type Candle,
} from '../../src/index.js';
import { fixture } from '../helpers.js';

// Closing prices from the classic RSI worked example (Wilder method, 14 periods).
const RSI_CLOSES = [
  44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.0, 46.03, 46.41, 46.22,
  45.64, 46.21, 46.25, 45.71, 46.45, 45.78, 45.35, 44.03, 44.18, 44.22, 44.57, 43.42, 42.66, 43.13,
];
// Exact Wilder values, computed independently in full precision. The worksheet usually printed with this
// example rounds its intermediate averages, so it reads about 0.07 higher on the first values (70.53).
const RSI_EXPECTED = [70.46, 66.25, 66.48, 69.35, 66.29, 57.92, 62.88, 63.21, 56.01, 62.34, 54.67, 50.39, 40.02, 41.49, 41.9, 45.5, 37.32, 33.09, 37.79];

// Real candles (recorded from Binance) for property tests.
const candles: Candle[] = fixture<unknown[][]>('binance/klines-1h.json').map((r) => ({
  time: r[0] as number,
  open: Number(r[1]),
  high: Number(r[2]),
  low: Number(r[3]),
  close: Number(r[4]),
  volume: Number(r[5]),
  closed: true,
}));
const closes = candles.map((c) => c.close);

// Naive reference implementations, written independently of the incremental ones.
const naiveSma = (xs: number[], p: number) => xs.map((_, i) => (i < p - 1 ? undefined : xs.slice(i - p + 1, i + 1).reduce((a, b) => a + b, 0) / p));
function naiveEma(xs: number[], p: number) {
  const k = 2 / (p + 1);
  const out: (number | undefined)[] = [];
  let prev: number | undefined;
  xs.forEach((x, i) => {
    if (i < p - 1) out.push(undefined);
    else if (i === p - 1) out.push((prev = xs.slice(0, p).reduce((a, b) => a + b, 0) / p));
    else out.push((prev = x * k + prev! * (1 - k)));
  });
  return out;
}

const close = (a: number | undefined, b: number | undefined, digits = 9) => {
  if (a === undefined || b === undefined) return expect(a).toBe(b);
  expect(a).toBeCloseTo(b, digits);
};

describe('SMA', () => {
  it('matches hand-computed values', () => {
    expect(sma([1, 2, 3, 4, 5], 3)).toEqual([undefined, undefined, 2, 3, 4]);
    expect(sma([5], 1)).toEqual([5]);
  });

  it('matches a naive rolling mean on real prices', () => {
    const expected = naiveSma(closes, 10);
    sma(closes, 10).forEach((v, i) => close(v, expected[i]));
  });

  it('stays accurate over a long series (no drift)', () => {
    const s = new SMA(7);
    const xs = Array.from({ length: 200_000 }, (_, i) => 1e6 + Math.sin(i) * 1e3 + (i % 13) * 0.1);
    for (const x of xs) s.next(x);
    const exact = xs.slice(-7).reduce((a, b) => a + b, 0) / 7;
    expect(Math.abs(s.value! - exact)).toBeLessThan(1e-6);
  });

  it('resets and validates', () => {
    const s = new SMA(2);
    s.next(1);
    s.next(3);
    expect(s.value).toBe(2);
    s.reset();
    expect(s.value).toBeUndefined();
    expect(s.next(5)).toBeUndefined();
    expect(() => new SMA(0)).toThrow(InvalidArgumentError);
    expect(() => new SMA(2.5)).toThrow(InvalidArgumentError);
    expect(() => s.next(NaN)).toThrow(InvalidArgumentError);
  });
});

describe('EMA', () => {
  it('is seeded with the SMA, then smooths with 2/(n+1)', () => {
    // period 3: seed (1+2+3)/3 = 2; then 2 + 0.5*(4-2) = 3; then 3 + 0.5*(8-3) = 5.5
    expect(ema([1, 2, 3, 4, 8], 3)).toEqual([undefined, undefined, 2, 3, 5.5]);
  });

  it('matches a naive implementation on real prices', () => {
    const expected = naiveEma(closes, 12);
    ema(closes, 12).forEach((v, i) => close(v, expected[i]));
  });

  it('incremental equals batch', () => {
    const e = new EMA(5);
    const inc = closes.map((x) => e.next(x));
    expect(inc).toEqual(ema(closes, 5));
  });
});

describe('RSI', () => {
  it('reproduces the classic 14-period worked example', () => {
    const out = rsi(RSI_CLOSES, 14);
    expect(out.slice(0, 14).every((v) => v === undefined)).toBe(true);
    const got = out.slice(14).map((v) => Number(v!.toFixed(2)));
    expect(got).toEqual(RSI_EXPECTED);
  });

  it('handles flat and one-way series', () => {
    expect(rsi([1, 1, 1, 1], 3).at(-1)).toBe(50);
    expect(rsi([1, 2, 3, 4], 3).at(-1)).toBe(100);
    expect(rsi([4, 3, 2, 1], 3).at(-1)).toBe(0);
  });

  it('stays within 0..100 on real prices and incremental equals batch', () => {
    const r = new RSI();
    const inc = closes.map((x) => r.next(x));
    expect(inc).toEqual(rsi(closes));
    for (const v of inc) {
      if (v === undefined) continue;
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(100);
    }
  });
});

describe('MACD', () => {
  it('equals EMA(fast) - EMA(slow), with the signal line as an EMA of it', () => {
    const fast = naiveEma(closes, 12);
    const slow = naiveEma(closes, 26);
    const line = closes.map((_, i) => (slow[i] === undefined ? undefined : fast[i]! - slow[i]!));
    const defined = line.filter((v): v is number => v !== undefined);
    const signal = naiveEma(defined, 9);
    const out = macd(closes);
    const firstIndex = 26 + 9 - 2;
    expect(out.findIndex((v) => v !== undefined)).toBe(firstIndex);
    out.forEach((v, i) => {
      if (v === undefined) return;
      const j = i - 25;
      close(v.macd, line[i]);
      close(v.signal, signal[j]);
      close(v.histogram, line[i]! - signal[j]!);
    });
  });

  it('validates periods and resets', () => {
    expect(() => new MACD({ fast: 26, slow: 12 })).toThrow(InvalidArgumentError);
    const m = new MACD({ fast: 2, slow: 3, signal: 2 });
    [1, 2, 3, 4, 5].forEach((x) => m.next(x));
    expect(m.value).toBeDefined();
    m.reset();
    expect(m.value).toBeUndefined();
  });
});

describe('Bollinger Bands', () => {
  it('uses the population standard deviation', () => {
    // [2, 4, 4, 4, 5, 5, 7, 9]: mean 5, population sd 2
    const out = bollinger([2, 4, 4, 4, 5, 5, 7, 9], { period: 8, stdDev: 2 });
    expect(out.at(-1)).toEqual({ middle: 5, upper: 9, lower: 1 });
  });

  it('middle equals the SMA and bands are symmetric on real prices', () => {
    const b = new BollingerBands({ period: 20 });
    const s = new SMA(20);
    for (const x of closes) {
      const v = b.next(x);
      const m = s.next(x);
      if (v === undefined) {
        expect(m).toBeUndefined();
        continue;
      }
      close(v.middle, m);
      close(v.upper - v.middle, v.middle - v.lower);
      expect(v.upper).toBeGreaterThanOrEqual(v.lower);
    }
  });

  it('collapses on a flat series', () => {
    expect(bollinger([3, 3, 3], { period: 3 }).at(-1)).toEqual({ middle: 3, upper: 3, lower: 3 });
  });
});

describe('ATR', () => {
  it('matches hand-computed Wilder values', () => {
    const bars = [
      { high: 10, low: 8, close: 9 }, // TR 2
      { high: 11, low: 9, close: 10 }, // TR max(2, 2, 0) = 2
      { high: 12, low: 11, close: 11.5 }, // TR max(1, 2, 1) = 2
      { high: 11.5, low: 7.5, close: 8 }, // TR max(4, 0, 4) = 4
    ];
    const out = atr(bars, 3);
    expect(out.slice(0, 2)).toEqual([undefined, undefined]);
    expect(out[2]).toBe(2);
    expect(out[3]).toBeCloseTo((2 * 2 + 4) / 3, 12);
  });

  it('accounts for gaps through the previous close', () => {
    const out = atr([{ high: 10, low: 9, close: 10 }, { high: 15, low: 14, close: 14.5 }], 2);
    // TR2 = max(1, |15 - 10|, |14 - 10|) = 5; ATR = (1 + 5) / 2
    expect(out[1]).toBe(3);
  });

  it('is positive on real candles and incremental equals batch', () => {
    const a = new ATR(14);
    const inc = candles.map((c) => a.next(c));
    expect(inc).toEqual(atr(candles, 14));
    expect(inc.filter((v) => v !== undefined).every((v) => v! > 0)).toBe(true);
  });
});

describe('VWAP', () => {
  it('weights the typical price by volume', () => {
    const t = Date.UTC(2026, 11, 1);
    const out = vwap([
      { time: t, high: 12, low: 9, close: 9, volume: 10 }, // typical 10
      { time: t + 60_000, high: 22, low: 19, close: 19, volume: 30 }, // typical 20
    ]);
    expect(out).toEqual([10, (10 * 10 + 20 * 30) / 40]);
  });

  it('restarts each UTC day with the day anchor, not with none', () => {
    const d1 = Date.UTC(2026, 11, 1, 23, 59);
    const d2 = Date.UTC(2026, 11, 2, 0, 0);
    const bars = [
      { time: d1, high: 10, low: 10, close: 10, volume: 1 },
      { time: d2, high: 20, low: 20, close: 20, volume: 1 },
    ];
    expect(vwap(bars)).toEqual([10, 20]);
    expect(vwap(bars, { anchor: 'none' })).toEqual([10, 15]);
  });

  it('is undefined until some volume is seen and stays within the day range', () => {
    const v = new VWAP();
    expect(v.next({ time: 0, high: 1, low: 1, close: 1, volume: 0 })).toBeUndefined();
    const day = candles.filter((c) => Math.floor(c.time / 86_400_000) === Math.floor(candles[0]!.time / 86_400_000));
    const out = vwap(day);
    const lo = Math.min(...day.map((c) => c.low));
    const hi = Math.max(...day.map((c) => c.high));
    expect(out.every((x) => x! >= lo && x! <= hi)).toBe(true);
  });
});
