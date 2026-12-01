// Ten live trades from Coinbase Exchange, with connection status. Needs Node 22+ (or pass a WebSocket).
// Run: npm run build && node examples/live-trades.mjs
import { CoinbaseProvider } from 'tickwire';

const coinbase = new CoinbaseProvider();
const trades = coinbase.streamTrades('BTC/USD', {
  onStatus: (status) => console.error(`[${status.type}]`),
});

let count = 0;
for await (const trade of trades) {
  console.log(new Date(trade.time).toISOString(), trade.side ?? '?', trade.size, '@', trade.price);
  if (++count === 10) break; // breaking out closes the connection
}
