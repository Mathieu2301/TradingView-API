# tickwire

<a href="https://github.com/Mathieu2301/tickwire"><img src="https://trendshift.io/api/badge/repositories/26416" alt="Mathieu2301/tickwire" width="250" height="55"/></a>

**The market toolkit for AI agents that write code.** Candle series you can trust, with a local cache, watchers that run around the clock, indicators and backtests, all from official exchange and broker APIs and running on your own machine.

> [!NOTE]
> This repository was previously known as TradingView-API. The TradingView integration has been removed at TradingView's request, and tickwire does not access TradingView's services in any way. Previous versions are no longer distributed.

- **Series you can trust:** history and live feed joined without gap or overlap, closed and forming candles told apart, gaps and duplicates detected, a local cache that only fetches what is new.
- **Watchers:** a condition in plain TypeScript, checked on every candle, for as many instruments as you like; an event when it triggers.
- **Official sources only:** public, documented exchange and broker APIs (Binance, Coinbase Exchange, Kraken, Alpaca), used within their limits.
- **One interface for every source:** the same `Candle`, `Quote` and `Trade` types, whichever provider you plug in.
- **Live streams that stay up:** WebSocket feeds as async iterables, with reconnection, backoff and re-subscription.
- **Local indicators and backtests:** SMA, EMA, RSI, MACD, Bollinger Bands, ATR and VWAP (incremental or batch), and an event-driven backtester with fees and slippage.
- **Small:** ESM, typed, no runtime dependencies. Node 20+ or Bun (streams need Node 22+, Bun, or a `WebSocket` you pass in). A small `tickwire` command for quick lookups.

> [!IMPORTANT]
> tickwire 0.1 is not published on npm yet. Until then, install it from this repository: `npm install github:Mathieu2301/tickwire#v0.1` (built on install).

## Quick start

```ts
import { BinanceProvider, rsi } from 'tickwire';

const binance = new BinanceProvider();

// The latest 200 hourly candles, oldest first
const candles = await binance.getCandles('BTC/USDT', '1h', { limit: 200 });
console.log(rsi(candles.map((c) => c.close), 14).at(-1));

// Best bid/ask and last price
const quote = await binance.getQuote('BTC/USDT');
```

Instruments are written `BASE/QUOTE` for crypto pairs (`BTC/USD`, `ETH/USDT`) and by ticker for stocks (`AAPL`). Each provider translates them into its own symbols. Timeframes are `1m`, `5m`, `1h`, `4h`, `1d`, `1w`, `1M`… (each provider lists what it supports in `provider.capabilities`).

### Series and cache

```ts
import { BinanceProvider, FileStore, loadCandles, checkCandles } from 'tickwire';

const store = new FileStore('.tickwire'); // JSON Lines files, readable by DuckDB, Polars or jq
const candles = await loadCandles({
  provider: new BinanceProvider(),
  instrument: 'ETH/USDT',
  timeframe: '1h',
  from: '6mo', // or a date
  store, // the next call only fetches the hours that closed since
});
checkCandles(candles, '1h'); // { gaps, duplicates, unordered, misaligned, … }
```

`liveCandles({ provider, instrument, timeframe, history: 200, store })` gives one continuous stream: the closed history first, then live updates. If the connection drops and periods are missed, they are fetched from the history API and emitted in order before going on.

### Watchers

```ts
import { BinanceProvider, watch, rsi, appendJsonl } from 'tickwire';

const log = appendJsonl('alerts.jsonl');
for await (const event of watch({
  provider: new BinanceProvider(),
  instruments: ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'],
  timeframe: '15m',
  name: 'oversold',
  when: ({ closes, candle }) => (rsi(closes, 14).at(-1) ?? 50) < 30 && { rsi: rsi(closes, 14).at(-1), price: candle.close },
})) {
  await log(event); // or postJson(webhookUrl)
}
```

A watcher fires when its condition becomes true and waits for it to turn false before firing again (`mode: 'every'` to change that, `cooldownMs` to space triggers). It checks closed candles by default, or every live update with `on: 'update'`. It uses next to no CPU, so one process can watch dozens of markets around the clock.

### Command line

```sh
tickwire candles binance BTC/USDT 1h --since 7d          # JSON summary + candles
tickwire candles alpaca AAPL 1d --since 1y --format csv
tickwire check coinbase ETH/USD 1h --since 30d            # gaps and duplicates
tickwire quote kraken BTC/USD
```

Output is JSON on stdout, errors are JSON on stderr. Candles go through the same cache (`$TICKWIRE_CACHE`, default `~/.cache/tickwire`).

### History over a range

```ts
import { CoinbaseProvider } from 'tickwire';

const coinbase = new CoinbaseProvider();
const november = await coinbase.getCandles('ETH/USD', '1h', {
  from: '2026-11-01T00:00:00Z',
  to: '2026-11-30T23:00:00Z',
}); // paged for you, within the provider's rate limit
```

### Live trades

```ts
import { KrakenProvider } from 'tickwire';

const kraken = new KrakenProvider();
const trades = kraken.streamTrades('BTC/USD', {
  onStatus: (s) => console.log(s.type), // connecting, open, reconnecting, closed
});

for await (const trade of trades) {
  console.log(trade.time, trade.side, trade.size, trade.price);
  if (trade.size > 1) break; // breaking out of the loop closes the connection
}
```

`streamCandles(instrument, timeframe)` works the same way: you get the running candle on every update, then the same candle with `closed: true` when its period ends. Stop a stream with `break`, `stream.close()`, or an `AbortSignal` (`{ signal }`).

### Indicators

Every indicator exists in two forms: a batch function over an array, and a class you feed one value at a time.

```ts
import { EMA, macd, bollinger, ATR } from 'tickwire';

const closes = candles.map((c) => c.close);
macd(closes); // [undefined, …, { macd, signal, histogram }]
bollinger(closes, { period: 20, stdDev: 2 });

const ema = new EMA(21);
for await (const candle of binance.streamCandles('BTC/USDT', '1m')) {
  if (candle.closed) console.log(ema.next(candle.close));
}
```

Available: `SMA`, `EMA`, `RSI` (Wilder), `MACD`, `BollingerBands`, `ATR` (Wilder), `VWAP` (daily or unanchored). Values are `undefined` while an indicator warms up.

### Backtest

```ts
import { backtest, SMA } from 'tickwire';

const fast = new SMA(10);
const slow = new SMA(40);

const { metrics, trades } = backtest({
  candles, // closed candles, oldest first
  initialCash: 10_000,
  feeRate: 0.001, // 0.1 % per fill
  slippage: 0.0005,
  strategy: (ctx) => {
    const f = fast.next(ctx.candle.close);
    const s = slow.next(ctx.candle.close);
    if (f === undefined || s === undefined) return;
    if (f > s && ctx.position === 0) ctx.buy();
    if (f < s && ctx.position > 0) ctx.sell();
  },
});

console.log(metrics); // totalReturn, maxDrawdown, sharpe, winRate, trades, totalFees, exposure…
```

The strategy runs after each candle closes, and its orders fill at the **next** candle's open: a strategy cannot trade on a price it has not seen. `ctx.lookback(n)` returns past candles only. Positions are long only in 0.1.

More in [`examples/`](examples).

## Providers

| Provider | Key needed | Markets | Streams |
|---|---|---|---|
| `BinanceProvider` | no | crypto spot | trades, candles |
| `CoinbaseProvider` | no | crypto spot | trades, candles (built from trades) |
| `KrakenProvider` | no | crypto spot (latest 720 candles per timeframe) | trades, candles |
| `AlpacaProvider` | free Alpaca key (`APCA_API_KEY_ID`, `APCA_API_SECRET_KEY`) | US stocks, IEX feed on the free plan | trades, 1-minute bars |

**Your use of each source is governed by that provider's terms, not by tickwire.** Most of them limit market data to personal, research or internal use, forbid redistributing it, and are not available in every country. tickwire hosts and redistributes no data, and is not affiliated with or endorsed by any provider. Read [docs/providers.md](docs/providers.md) for each provider's endpoints, rate limits and terms before you use it.

## Use it with an agent

tickwire is built for agents that write and run code: plain TypeScript (Node or Bun), typed results, typed errors. [docs/agents.md](docs/agents.md) is a short guide written for them. To have an agent that learns your trading strategy and watches the markets for you around the clock, start from the [day trader agent dream on molted.studio](https://molted.studio/dreams/ai-agent-for-day-traders). See [docs/positioning.md](docs/positioning.md) for where the project is heading.

## Errors

Everything thrown by tickwire extends `TickwireError`:

| Error | When |
|---|---|
| `InvalidArgumentError` | bad timeframe, instrument or range |
| `NotSupportedError` | the provider does not offer this timeframe or market |
| `AuthenticationError` | missing or rejected API key |
| `RateLimitError` | the provider rate-limited you (`retryAfterMs` when known) |
| `NetworkError` | the provider could not be reached or timed out |
| `ProviderError` | the provider returned an error (`status`, `code`) or an unexpected payload |

Requests are retried on network errors, 5xx and 429 answers (twice by default, `retries` option), honouring `Retry-After`.

## Development

```sh
npm install
npm run typecheck && npm run lint && npm test && npm run build
```

Tests run offline against responses recorded from the real APIs (`tests/fixtures`, refreshed with `npm run fixtures:record`). Live checks are opt-in: `npm run test:live`.

## Need help with a project?

Tell us about it through [this form](https://forms.gle/qPp5RKo8L55C5oJE7).

## License

ISC
