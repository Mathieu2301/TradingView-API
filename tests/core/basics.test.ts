import { describe, expect, it } from 'vitest';
import {
  InvalidArgumentError,
  NotSupportedError,
  ProviderError,
  RateLimitError,
  TickwireError,
  instrument,
  parseTimeframe,
  timeframeToMs,
} from '../../src/index.js';

describe('parseTimeframe', () => {
  it.each([
    ['1s', 1_000],
    ['1m', 60_000],
    ['15m', 900_000],
    ['4h', 14_400_000],
    ['1d', 86_400_000],
    ['1w', 604_800_000],
  ])('%s = %d ms', (tf, ms) => {
    expect(timeframeToMs(tf)).toBe(ms);
  });

  it('distinguishes minutes and months', () => {
    expect(parseTimeframe('1m').unit).toBe('m');
    expect(parseTimeframe('1M').unit).toBe('M');
  });

  it.each(['', '0m', '1x', 'm', '1.5h', '-1h', '01m', '1 h'])('rejects %j', (tf) => {
    expect(() => parseTimeframe(tf)).toThrow(InvalidArgumentError);
  });
});

describe('instrument', () => {
  it('parses crypto pairs', () => {
    expect(instrument('btc/usd')).toEqual({ symbol: 'BTC/USD', base: 'BTC', quote: 'USD', assetClass: 'crypto' });
  });

  it('parses stock tickers', () => {
    expect(instrument('aapl')).toEqual({ symbol: 'AAPL', base: 'AAPL', quote: 'USD', assetClass: 'stock' });
    expect(instrument('BRK.B').base).toBe('BRK.B');
  });

  it('keeps a native override and passes instruments through', () => {
    const inst = instrument('BTC/USD', { native: 'XBTUSD' });
    expect(inst.native).toBe('XBTUSD');
    expect(instrument(inst)).toBe(inst);
  });

  it.each(['', 'BTC/', '/USD', 'BTC USD', 'A/B/C', 'BTC:USD'])('rejects %j', (s) => {
    expect(() => instrument(s)).toThrow(InvalidArgumentError);
  });
});

describe('errors', () => {
  it('share one base class and keep their details', () => {
    const rate = new RateLimitError('slow down', { provider: 'binance', retryAfterMs: 1500 });
    const prov = new ProviderError('bad', { provider: 'kraken', status: 400, code: 'EQuery' });
    for (const e of [rate, prov, new NotSupportedError('x'), new InvalidArgumentError('y')]) {
      expect(e).toBeInstanceOf(TickwireError);
      expect(e).toBeInstanceOf(Error);
    }
    expect(rate).toMatchObject({ name: 'RateLimitError', provider: 'binance', retryAfterMs: 1500 });
    expect(prov).toMatchObject({ name: 'ProviderError', status: 400, code: 'EQuery' });
  });

  it('keeps the cause', () => {
    const cause = new Error('root');
    expect(new TickwireError('wrapped', { cause }).cause).toBe(cause);
  });
});
