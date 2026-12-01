// Hourly candles from Binance, then RSI and MACD computed locally.
// Run: npm run build && node examples/candles-and-indicators.mjs
import { BinanceProvider, macd, rsi } from 'tickwire';

const binance = new BinanceProvider();
const candles = await binance.getCandles('BTC/USDT', '1h', { limit: 200 });
const closes = candles.map((c) => c.close);

const lastRsi = rsi(closes, 14).at(-1);
const lastMacd = macd(closes).at(-1);
const last = candles.at(-1);

console.log(`BTC/USDT ${new Date(last.time).toISOString()} close ${last.close}`);
console.log(`RSI(14) ${lastRsi.toFixed(2)}`);
console.log(`MACD ${lastMacd.macd.toFixed(2)} signal ${lastMacd.signal.toFixed(2)} histogram ${lastMacd.histogram.toFixed(2)}`);
