# Getting started

```sh
npm install tickwire   # or: bun add tickwire
```

TickWire is ESM, typed, with no runtime dependencies. It runs on Node 20+ or Bun (streams need Node 22+, Bun, or a `WebSocket` you pass in). If an AI agent writes the code, give it [agents.md](agents.md).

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

## Series and cache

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

## Watchers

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

## Command line

```sh
tickwire candles binance BTC/USDT 1h --since 7d          # JSON summary + candles
tickwire candles alpaca AAPL 1d --since 1y --format csv
tickwire check coinbase ETH/USD 1h --since 30d            # gaps and duplicates
tickwire quote kraken BTC/USD
```

Output is JSON on stdout, errors are JSON on stderr. Candles go through the same cache (`$TICKWIRE_CACHE`, default `~/.cache/tickwire`).

## History over a range

```ts
import { CoinbaseProvider } from 'tickwire';

const coinbase = new CoinbaseProvider();
const november = await coinbase.getCandles('ETH/USD', '1h', {
  from: '2026-11-01T00:00:00Z',
  to: '2026-11-30T23:00:00Z',
}); // paged for you, within the provider's rate limit
```

## Live trades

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

## Indicators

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

## Backtest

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

The strategy runs after each candle closes, and its orders fill at the **next** candle's open: a strategy cannot trade on a price it has not seen. `ctx.lookback(n)` returns past candles only. The backtest is long only.

## Trade history

```ts
import { importFills, roundTrips, loadTripContext, groupBy } from 'tickwire';

const fills = await importFills('kraken', { from: '1y' }); // the trader's read-only key, from the environment
const { trips } = roundTrips(fills); // flat to long/short and back to flat, P&L net of fees
const rich = await loadTripContext(trips, { timeframe: '1h' }); // trend, RSI, ATR %, distances, hour… at entry and exit
console.table(groupBy(rich, 'context.entry.hour'));
```

On Binance, trades made with Convert come from `importFills('binance-convert')` (same key); OANDA fills from `importFills('oanda')` (live) or `'oanda-practice'`. CSV exports work too: `fillsFromCsv(text)`. The recipe in [agents.md](agents.md#learn-a-traders-strategy) goes further.

More in [`examples/`](../examples).

## Providers

| Provider | Key needed | Markets | Streams |
|---|---|---|---|
| `BinanceProvider` | no | crypto spot | trades, candles |
| `CoinbaseProvider` | no | crypto spot | trades, candles (built from trades) |
| `KrakenProvider` | no | crypto spot (latest 720 candles per timeframe) | trades, candles |
| `AlpacaProvider` | free Alpaca key (`APCA_API_KEY_ID`, `APCA_API_SECRET_KEY`) | US stocks, IEX feed on the free plan | trades, 1-minute bars |
| `IbkrProvider` | your IBKR login, through your own Client Portal Gateway | stocks, futures (`ES@2026-12`), any contract by conid | candles (polled) |
| `OandaProvider` | your OANDA token (`OANDA_PRACTICE_TOKEN`, or `OANDA_LIVE_TOKEN`) | forex (`EUR/USD`), gold and silver (`XAU/USD`), CFDs | candles (polled) |

Interactive Brokers goes through IBKR's Client Portal Gateway, which you run and log in to yourself
(`https://localhost:5000`, two-factor login, once a day):

```ts
import { IbkrProvider } from 'tickwire';
const ibkr = new IbkrProvider();
const es = await ibkr.getCandles('ES@2026-12', '5m', { limit: 300 }); // ES alone = nearest contract
```

`tickwire ibkr status` checks the login, `tickwire ibkr futures NQ` lists the contracts. Setup, market data
subscriptions and limits: [providers.md](providers.md#interactive-brokers).

OANDA takes a personal access token from your account's "Manage API Access" page (practice by default):

```ts
import { OandaProvider } from 'tickwire';
const oanda = new OandaProvider(); // OANDA_PRACTICE_TOKEN
const gold = await oanda.getCandles('XAU/USD', '1h', { limit: 300 });
```

`tickwire oanda instruments` lists what your account trades. Details: [providers.md](providers.md#oanda).

Other sources (a broker, a data vendor, your own files) plug in with `defineProvider`, and several sources can be
combined or compared: see [Your own sources](providers.md#your-own-sources).

**Your use of each source is governed by that provider's terms, not by TickWire.** Most of them limit market data to personal, research or internal use, forbid redistributing it, and are not available in every country. TickWire hosts and redistributes no data, and is not affiliated with or endorsed by any provider. Read [docs/providers.md](providers.md) for each provider's endpoints, rate limits and terms before you use it.

## Orders

Orders always go through a guard holding your limits. Start on a sandbox: an Alpaca paper account, the Binance
Spot Test Network, an Interactive Brokers paper account or an OANDA practice account.

```ts
import { BinanceTestnetBroker, guard } from 'tickwire';
const broker = guard(new BinanceTestnetBroker(), { // BINANCE_TESTNET_API_KEY / BINANCE_TESTNET_API_SECRET
  instruments: ['BTC/USDT'],
  maxOrderNotional: 100,
  dailyLossLimit: 50,
});
const r = await broker.placeOrder({ instrument: 'BTC/USDT', side: 'buy', notional: 20, clientOrderId: 'first-test' });
console.log(r.status, r.status === 'placed' ? r.order.fills : undefined);
await broker.kill('done for today'); // refuse new orders and cancel open ones; broker.resume() undoes it
```

| Broker | Keys | Markets |
|---|---|---|
| `AlpacaPaperBroker` (`alpaca-paper`) | paper account key: `APCA_API_KEY_ID`, `APCA_API_SECRET_KEY` | US stocks, crypto |
| `BinanceTestnetBroker` (`binance-testnet`) | testnet.binance.vision key: `BINANCE_TESTNET_API_KEY`, `BINANCE_TESTNET_API_SECRET` | crypto spot |
| `IbkrPaperBroker` (`ibkr-paper`) | none: your Client Portal Gateway, logged in with the paper username | stocks, futures (valued with their multiplier) |
| `OandaPracticeBroker` (`oanda-practice`) | practice token: `OANDA_PRACTICE_TOKEN` | forex, metals (sizes in units of the base) |

Real money: `AlpacaLiveBroker` (`alpaca-live`, `ALPACA_LIVE_API_KEY_ID` / `ALPACA_LIVE_API_SECRET_KEY`),
`BinanceLiveBroker` (`binance-live`, `BINANCE_TRADE_API_KEY` / `BINANCE_TRADE_API_SECRET`), `IbkrLiveBroker`
(`ibkr-live`, the gateway logged in with your live username) and `OandaLiveBroker` (`oanda-live`, `OANDA_LIVE_TOKEN`). The guard refuses them unless your limits contain
`live: true`, `dailyLossLimit` and `maxOrderSize`; orders inside the limits then go out without confirmation
(add `confirm` to approve each one). You are responsible for every order sent from your account: see
[Orders with real money](agents.md#orders-with-real-money).

On Solana, `SolanaBroker` (`solana`) builds Jupiter swaps for your own wallet to sign and never moves funds
itself; `SolanaLiveBroker` (`solana-live`) signs with a dedicated hot wallet (`SOLANA_HOT_WALLET_KEY`, small funds
only) under the same live limits. Both need `allowedMints`, the token mints they may swap. Reading a wallet needs
no key: `tickwire solana balances --address <wallet>`, `tickwire trades import solana --address <wallet>`. See
[Solana wallets and swaps](agents.md#solana-wallets-and-swaps).

The limits (`maxOrderSize`, `maxPosition`, `maxPositionNotional`, `maxOrdersPerDay`, `allowShort`, `confirm`,
`dryRun`) and the kill switch are described in the [guide for agents](agents.md#orders-on-a-paper-account).
Command line: `tickwire order place binance-testnet BTC/USDT buy 0.001` (dry run, `--submit` to send),
`tickwire orders`, `positions`, `account`, `kill`, `resume`.

## Errors

Everything thrown by TickWire extends `TickwireError`:

| Error | When |
|---|---|
| `InvalidArgumentError` | bad timeframe, instrument or range |
| `NotSupportedError` | the provider does not offer this timeframe or market |
| `AuthenticationError` | missing or rejected API key |
| `RateLimitError` | the provider rate-limited you (`retryAfterMs` when known) |
| `NetworkError` | the provider could not be reached or timed out |
| `ProviderError` | the provider returned an error (`status`, `code`) or an unexpected payload |
| `OrderRefusedError` | the order guard refused an order (`reason`); nothing was sent |

Requests are retried on network errors, 5xx and 429 answers (twice by default, `retries` option), honouring `Retry-After`.

## Development

```sh
npm install
npm run typecheck && npm run lint && npm test && npm run build
```

Tests run offline against responses recorded from the real APIs (`tests/fixtures`, refreshed with `npm run fixtures:record`). Live checks are opt-in: `npm run test:live`.
