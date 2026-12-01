// Watch three pairs on Binance and log an event when RSI 14 drops under 30 on a closed 15-minute candle.
// Run: node examples/watch-oversold.mjs (Node 22+) or bun examples/watch-oversold.mjs. Stop with Ctrl+C.
import { appendJsonl, BinanceProvider, rsi, watch } from 'tickwire';

const log = appendJsonl('alerts.jsonl');
const events = watch({
  provider: new BinanceProvider(),
  instruments: ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'],
  timeframe: '15m',
  name: 'oversold',
  onStatus: (s) => console.error(s.instrument, s.type),
  when: ({ closes, candle }) => {
    const value = rsi(closes, 14).at(-1);
    return value !== undefined && value < 30 && { rsi: Number(value.toFixed(1)), price: candle.close };
  },
});

for await (const event of events) {
  await log(event);
  console.log(JSON.stringify(event));
}
