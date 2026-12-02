// Offline smoke test of the built package (used in CI on Node 20, where the test runner cannot run).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { AlpacaProvider, addContext, backtest, BinanceProvider, binanceSignature, checkCandles, CoinbaseProvider, fillsFromCsv, groupBy, KrakenProvider, krakenSignature, loadCandles, macd, MemoryStore, roundTrips, rsi, SMA, instrument, defineProvider, combineProviders, checkProvider, registerProvider, createProvider } from 'tickwire';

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
// Trade history: WebCrypto signatures (doc examples), CSV, round trips, context.
assert.equal(await binanceSignature('NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j', 'symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559'), 'c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71');
assert.equal(await krakenSignature('kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==', '/0/private/AddOrder', '1616492376594', 'nonce=1616492376594&ordertype=limit&pair=XBTUSD&price=37500&type=buy&volume=1.25'), '4/dpxb3iT4tp/ZCVEwSnEsLxx0bqyhLpdfOpc6fn7OR8+UClSV5n9E6aSS8MPtnRfp32bAb0nmbRn6H8ndwLUQ==');
const t = (i) => new Date(candles[i].time + 1).toISOString();
const csv = `time,side,price,size,symbol\n${t(30)},buy,${candles[29].close},1,BTC/USDT\n${t(40)},sell,${candles[39].close},1,BTC/USDT\n`;
const { trips } = roundTrips(fillsFromCsv(csv, { provider: 'binance' }).fills);
assert.equal(trips.length, 1);
const [rich] = addContext(trips, { 'BTC/USDT': candles });
assert.equal(rich.context.entry.bars, 30);
assert.equal(groupBy([rich], 'side')[0].count, 1);
// Custom sources: defineProvider, registry, combine, contract check.
const now = candles.at(-1).time + 3_600_000 * 2;
const own = defineProvider({ id: 'smoke-feed', timeframes: ['1h'], getCandles: async () => candles, clock: { now: () => now, sleep: async () => {} } });
registerProvider(own);
assert.equal((await createProvider('smoke-feed').getCandles('BTC/USDT', '1h', { limit: 5 })).length, 5);
const down = defineProvider({ id: 'down', timeframes: ['1h'], getCandles: async () => { throw new Error('down'); } });
assert.equal((await combineProviders({ providers: [down, own] }).getCandles('BTC/USDT', '1h', { limit: 3 })).length, 3);
assert.equal((await checkProvider(own, 'BTC/USDT')).ok, true);
const plugin = execFileSync(process.execPath, [new URL('../dist/cli.js', import.meta.url).pathname, 'providers', '--plugin', new URL('../examples/plugin-csv-candles.mjs', import.meta.url).pathname], { encoding: 'utf8' });
assert.deepEqual(JSON.parse(plugin).plugins, ['csv-files']);
const help = execFileSync(process.execPath, [new URL('../dist/cli.js', import.meta.url).pathname, '--help'], { encoding: 'utf8' });
assert.match(help, /tickwire candles/);
assert.match(help, /tickwire trades import/);
console.log(`smoke ok on Node ${process.version}`);
