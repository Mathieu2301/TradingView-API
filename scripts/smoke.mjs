// Offline smoke test of the built package (used in CI on Node 20, where the test runner cannot run).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { AlpacaProvider, backtest, BinanceProvider, checkCandles, CoinbaseProvider, KrakenProvider, loadCandles, macd, MemoryStore, rsi, SMA, instrument } from 'tickwire';

const rows = JSON.parse(readFileSync(new URL('../tests/fixtures/binance/klines-1h.json', import.meta.url), 'utf8'));
const candles = rows.map((r) => ({ time: r[0], open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5], closed: true }));

const fetch = async () => new Response(JSON.stringify(rows));
const fetched = await new BinanceProvider({ fetch }).getCandles('BTC/USDT', '1h', { from: rows[0][0], limit: 48 });
assert.deepEqual(fetched, candles);

assert.equal(rsi(candles.map((c) => c.close)).length, candles.length);
assert.ok(macd(candles.map((c) => c.close)).at(-1).signal !== undefined);
const sma = new SMA(5);
const result = backtest({ candles, strategy: (ctx) => { const v = sma.next(ctx.candle.close); if (v && ctx.position === 0) ctx.buy(); } });
assert.ok(Number.isFinite(result.metrics.totalReturn));
for (const P of [CoinbaseProvider, KrakenProvider, AlpacaProvider]) assert.ok(new P().id);
assert.equal(instrument('eth/usd').symbol, 'ETH/USD');
const store = new MemoryStore();
const cached = await loadCandles({ provider: new BinanceProvider({ fetch }), instrument: 'BTC/USDT', timeframe: '1h', from: rows[0][0], to: rows.at(-1)[0], store });
assert.equal(cached.length, candles.length);
assert.equal(checkCandles(cached, '1h').duplicates.length, 0);
const help = execFileSync(process.execPath, [new URL('../dist/cli.js', import.meta.url).pathname, '--help'], { encoding: 'utf8' });
assert.match(help, /tickwire candles/);
console.log(`smoke ok on Node ${process.version}`);
