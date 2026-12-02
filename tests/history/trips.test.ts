import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fillsFromCsv, fillsToCsv, instrument, InvalidArgumentError, parseAmount, parseCsv, parseVenueSymbol, roundTrips, type Fill } from '../../src/index.js';

const T = Date.UTC(2026, 0, 5, 10);
const M = 60_000;
let seq = 0;
function fill(side: 'buy' | 'sell', price: number, size: number, minutes: number, extra: Partial<Fill> = {}): Fill {
  return { provider: 'binance', instrument: instrument('BTC/USDT'), time: T + minutes * M, side, price, size, fee: 0, feeAsset: 'USDT', id: String(++seq), ...extra };
}

describe('roundTrips', () => {
  it('builds a long trip from partial fills, net of fees', () => {
    const { trips, open, unmatched } = roundTrips([
      fill('buy', 100, 0.4, 0, { fee: 0.04, orderId: 'a' }),
      fill('buy', 101, 0.6, 1, { fee: 0.06, orderId: 'a' }),
      fill('sell', 110, 1, 30, { fee: 0.11 }),
    ]);
    expect(open).toEqual([]);
    expect(unmatched).toEqual([]);
    expect(trips).toHaveLength(1);
    const t = trips[0]!;
    expect(t).toMatchObject({ id: 'BTC/USDT#1', side: 'long', size: 1, maxSize: 1, entryTime: T, exitTime: T + 30 * M, durationMs: 30 * M, unpricedFees: 0 });
    expect(t.entryPrice).toBeCloseTo(100.6);
    expect(t.exitPrice).toBe(110);
    expect(t.grossPnl).toBeCloseTo(9.4);
    expect(t.fees).toBeCloseTo(0.21);
    expect(t.pnl).toBeCloseTo(9.19);
    expect(t.return).toBeCloseTo(9.19 / 100.6);
  });

  it('scales in and out and tracks the largest size', () => {
    const { trips } = roundTrips([fill('buy', 10, 1, 0), fill('sell', 12, 0.5, 1), fill('buy', 11, 1, 2), fill('sell', 13, 1.5, 3)]);
    expect(trips).toHaveLength(1);
    expect(trips[0]!.maxSize).toBe(1.5);
    expect(trips[0]!.size).toBe(2);
    expect(trips[0]!.grossPnl).toBeCloseTo(0.5 * 12 + 1.5 * 13 - 10 - 11);
  });

  it('splits a fill that flips a stock position into an exit and a new short entry', () => {
    const aapl = instrument('AAPL');
    const f = (side: 'buy' | 'sell', price: number, size: number, m: number) => fill(side, price, size, m, { provider: 'alpaca', instrument: aapl, fee: size * 0.01, feeAsset: 'USD' });
    const { trips, open } = roundTrips([f('buy', 100, 10, 0), f('sell', 105, 15, 5), f('buy', 103, 5, 9)]);
    expect(trips.map((t) => t.side)).toEqual(['long', 'short']);
    expect(trips[0]!.exits[0]!.size).toBe(10);
    expect(trips[0]!.exits[0]!.fee).toBeCloseTo(0.1);
    expect(trips[1]!.entries[0]!.size).toBe(5);
    expect(trips[1]!.grossPnl).toBeCloseTo(10);
    expect(open).toEqual([]);
  });

  it('does not short crypto by default: a sell while flat is unmatched', () => {
    const { trips, unmatched, open } = roundTrips([fill('sell', 100, 1, 0), fill('buy', 90, 2, 1)]);
    expect(trips).toEqual([]);
    expect(unmatched).toHaveLength(1);
    expect(open[0]).toMatchObject({ side: 'long', size: 2, entryPrice: 90 });
    expect(roundTrips([fill('sell', 100, 1, 0), fill('buy', 90, 1, 1)], { allowShort: true }).trips[0]!.pnl).toBeCloseTo(10);
  });

  it('allows shorts on forex and futures by default, reads their venue symbols', () => {
    const eur = parseVenueSymbol('eurusd', { assetClass: 'forex' });
    expect(eur).toMatchObject({ symbol: 'EUR/USD', assetClass: 'forex' });
    expect(parseVenueSymbol('ES@2026-12')).toMatchObject({ symbol: 'ES@2026-12', assetClass: 'future', expiry: '2026-12' });
    expect(parseVenueSymbol('ESZ6', { assetClass: 'future' })).toMatchObject({ symbol: 'ESZ6', assetClass: 'future' });
    expect(() => parseVenueSymbol('EURO', { assetClass: 'forex' })).toThrow(InvalidArgumentError);
    const es = instrument('ES@2026-12');
    const f = (side: 'buy' | 'sell', price: number, m: number, i = es) => fill(side, price, 1, m, { provider: 'ibkr', instrument: i, feeAsset: 'USD' });
    expect(roundTrips([f('sell', 6000, 0), f('buy', 5990, 1)]).trips[0]).toMatchObject({ side: 'short', grossPnl: 10 });
    expect(roundTrips([f('sell', 1.1, 0, eur), f('buy', 1.09, 1, eur)]).trips[0]!.side).toBe('short');
  });

  it('converts base fees, counts fees it cannot price', () => {
    // Buying 1 BTC with a 0.001 BTC fee leaves 0.999 BTC: selling it closes the trip.
    const r = roundTrips([fill('buy', 100, 1, 0, { fee: 0.001, feeAsset: 'BTC' }), fill('sell', 110, 0.999, 1, { fee: 0.01, feeAsset: 'BNB' })]);
    expect(r.open).toEqual([]);
    const t = r.trips[0]!;
    expect(t.size).toBeCloseTo(0.999);
    expect(t.fees).toBeCloseTo(0.1);
    expect(t.unpricedFees).toBe(1);
    // Paid 100 for 1 BTC (fee included), sold 0.999 at 110.
    expect(t.pnl).toBeCloseTo(0.999 * 110 - 100);
    const priced = roundTrips([fill('buy', 100, 1, 0, { fee: 0.01, feeAsset: 'BNB' }), fill('sell', 100, 1, 1)], { feeValue: (f) => (f.feeAsset === 'BNB' ? f.fee * 600 : f.fee) });
    expect(priced.trips[0]!.fees).toBeCloseTo(6);
  });

  it('keeps instruments apart, drops duplicates and tolerates float dust', () => {
    const eth = instrument('ETH/USDT');
    const dup = fill('buy', 1, 0.1, 0);
    const { trips } = roundTrips([
      dup,
      dup,
      fill('buy', 1, 0.2, 1),
      fill('buy', 2000, 1, 2, { instrument: eth }),
      fill('sell', 2, 0.3, 3),
      fill('sell', 2100, 1, 4, { instrument: eth }),
    ]);
    expect(trips.map((t) => t.id)).toEqual(['BTC/USDT#1', 'ETH/USDT#1']);
    expect(trips[0]!.size).toBeCloseTo(0.3);
  });
});

describe('CSV import', () => {
  it('parses quoted CSV', () => {
    expect(parseCsv('a,b\n"x,1","say ""hi"""\r\n\n')).toEqual([['a', 'b'], ['x,1', 'say "hi"']]);
    expect(parseCsv('a,b,c\r\n1,"x\ny",\n,,3\n,,\n4,5,')).toEqual([['a', 'b', 'c'], ['1', 'x\ny', ''], ['', '', '3'], ['4', '5', '']]);
    expect(parseCsv('﻿a;b\n1;2', ';')).toEqual([['a', 'b'], ['1', '2']]);
    expect(parseAmount('0.00100000BTC')).toEqual({ value: 0.001, asset: 'BTC' });
    expect(parseAmount('1,234.5')).toEqual({ value: 1234.5 });
  });

  it('reads the Kraken trades export', () => {
    const r = fillsFromCsv(readFileSync(new URL('../fixtures/history/kraken-trades.csv', import.meta.url), 'utf8'));
    expect(r.format).toBe('kraken');
    expect(r.skipped).toEqual([]);
    expect(r.fills.map((f) => [f.instrument.symbol, f.side, f.size, f.fee, f.feeAsset, f.provider])).toEqual([
      ['BTC/USD', 'buy', 0.01, 0.48, 'USD', 'kraken'],
      ['BTC/USD', 'buy', 0.02, 0.96, 'USD', 'kraken'],
      ['ETH/EUR', 'sell', 0.1, 0.44, 'EUR', 'kraken'],
    ]);
    expect(r.fills[0]!.time).toBe(Date.UTC(2023, 6, 6, 18, 22, 49, 639));
    expect(r.fills[0]!.orderId).toBe('OQCLML-BW3P3-BUCMWZ');
  });

  it('reads Binance-style columns with units in the values', () => {
    const csv = 'Date(UTC),Pair,Side,Price,Executed,Amount,Fee\n2024-03-01 10:00:00,BTCUSDT,BUY,60000,0.01000000BTC,600USDT,0.00001BTC\n2024-03-01 12:00:00,BTCUSDT,SELL,61000,0.00999000BTC,609.39USDT,0.6094USDT\n';
    const r = fillsFromCsv(csv);
    expect(r.format).toBe('binance');
    expect(r.fills[0]).toMatchObject({ provider: 'binance', side: 'buy', price: 60000, size: 0.01, fee: 0.00001, feeAsset: 'BTC', time: Date.UTC(2024, 2, 1, 10) });
    expect(r.fills[1]!.feeAsset).toBe('USDT');
  });

  it('reads Coinbase fills report columns', () => {
    const csv = 'portfolio,trade id,product,side,created at,size,size unit,price,fee,total,price/fee/total unit\ndefault,123,ETH-USD,BUY,2024-01-02T03:04:05.000Z,0.5,ETH,2300,1.15,-1151.15,USD\n';
    const r = fillsFromCsv(csv);
    expect(r.format).toBe('coinbase');
    expect(r.fills[0]).toMatchObject({ provider: 'coinbase', id: '123', side: 'buy', size: 0.5, price: 2300, fee: 1.15, feeAsset: 'USD' });
  });

  it('maps generic files, reports bad rows, and round-trips its own format', () => {
    const csv = 'When;Action;Qty;Fill Price;Commission\n2024-05-01 15:30;Buy;10;180.5;1\n2024-05-01 16:00;??;10;181;1\n2024-05-01 17:00;Sell;10;182;1\n';
    expect(() => fillsFromCsv(csv)).toThrow(/time/);
    const r = fillsFromCsv(csv, { mapping: { time: 'When' }, instrument: 'AAPL', provider: 'ibkr', utcOffsetMinutes: -240 });
    expect(r.format).toBe('generic');
    expect(r.skipped).toEqual([{ line: 3, reason: 'unknown side "??"' }]);
    expect(r.fills[0]).toMatchObject({ provider: 'ibkr', side: 'buy', size: 10, price: 180.5, fee: 1, time: Date.UTC(2024, 4, 1, 19, 30) });
    expect(() => fillsFromCsv('time,side,price,size\n1,buy,1,1\n')).toThrow(InvalidArgumentError);
    const again = fillsFromCsv(fillsToCsv(r.fills));
    expect(again.format).toBe('tickwire');
    expect(again.fills).toEqual(r.fills.map((f) => ({ ...f, instrument: expect.objectContaining({ symbol: 'AAPL' }) })));
  });
});
