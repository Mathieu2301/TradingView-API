# TickWire for agents

This guide is for AI agents that use TickWire on their own computer. Write short TypeScript scripts and run them with `bun script.ts`, or with Node 22+ (`node script.mjs`). Use `tickwire` on the command line for quick lookups.

Install with `npm install tickwire` (or `bun add tickwire`); the `tickwire` command comes with it (`npx tickwire --help`).

## Rules

- **Only official provider APIs, used with the user's own access.**
  - Binance, Coinbase and Kraken market data needs no key.
  - Alpaca needs the user's key in `APCA_API_KEY_ID` and `APCA_API_SECRET_KEY`.
  - Importing the trader's own history needs their read-only key for that venue (see below).
  - Data is for the user's own use: never redistribute it. Each provider's terms are in [providers.md](providers.md).
- **Instruments.** Crypto pairs are written `BASE/QUOTE` (`BTC/USDT` on Binance, `BTC/USD` on Coinbase and Kraken). Stocks are written by ticker (`AAPL`, Alpaca). For your own sources: forex pairs are `instrument('EUR/USD', { assetClass: 'forex' })`, futures `ES@2026-12` (root and contract month; `ES` alone is the source's continuous contract). Shorts are allowed by default on stocks, forex and futures, not on crypto.
- **Timeframes:** `1m 5m 15m 1h 4h 1d 1w 1M`. Durations for ranges: `90m 12h 7d 2w 6mo 1y`.
- **Times are milliseconds since the epoch, in UTC.** A candle's `time` is its open time, and `closed: false` means it is still forming.
- **Keep outputs small.** Print summaries (last value, counts, extremes), not thousands of candles.

## Recipes

**Candles for a range, cached between runs**

```ts
import { BinanceProvider, FileStore, defaultCacheDir, loadCandles } from 'tickwire';
const candles = await loadCandles({
  provider: new BinanceProvider(), instrument: 'BTC/USDT', timeframe: '1h',
  from: '7d', store: new FileStore(await defaultCacheDir()),
});
```

Shell: `tickwire candles binance BTC/USDT 1h --since 7d`. It uses the same cache.

**Indicators**

```ts
import { rsi, macd } from 'tickwire';
const closes = candles.map((c) => c.close);
console.log({ rsi14: rsi(closes, 14).at(-1), macd: macd(closes).at(-1) });
```

**Data quality.** `checkCandles(candles, '1h')` lists gaps, duplicates and misaligned candles. Gaps are normal for stocks outside market hours and for illiquid pairs.

**Watch markets around the clock**

```ts
import { BinanceProvider, watch, rsi, appendJsonl } from 'tickwire';
const log = appendJsonl('/home/agent/alerts/oversold.jsonl');
for await (const e of watch({
  provider: new BinanceProvider(), instruments: ['ETH/USDT', 'SOL/USDT'], timeframe: '15m', name: 'oversold',
  when: ({ closes }) => { const v = rsi(closes, 14).at(-1); return v !== undefined && v < 30 && { rsi: v }; },
})) await log(e);
```

How to run it:
- Start it as a background process and keep its PID, so you can stop it later.
- To be woken up, have a scheduled check read the new lines of the `.jsonl` file, or send them to a webhook with `postJson(url)`.
- After a machine restart, start the watchers again.

Two defaults to know:
- A watcher fires when its condition becomes true. It fires again only after the condition has turned false and back to true.
- `detail` is whatever the condition returned. Put in it what you will need to explain the alert.

**Backtest a rule**

```ts
import { backtest, rsi } from 'tickwire';
const result = backtest({ candles, strategy: (ctx) => {
  const v = rsi(ctx.lookback(50).map((c) => c.close), 14).at(-1);
  if (v === undefined) return;
  if (v < 30 && ctx.position === 0) ctx.buy();
  if (v > 55 && ctx.position > 0) ctx.sell();
} });
console.log(result.metrics);
```

The strategy only sees closed candles, and orders fill at the next candle's open. Default fees are 0.1 %, and default slippage is 0.05 %.

**Another source, or several**

The trader may use a broker or a data vendor TickWire does not cover. Wrap it in a few lines, check it, then use it like any provider:

```ts
import { defineProvider, checkProvider, combineProviders, compareCandles, BinanceProvider, KrakenProvider } from 'tickwire';
const vendor = defineProvider({
  id: 'vendor', timeframes: ['1m', '1h', '1d'],
  // Return the candles of [from, to]; tickwire sorts, trims to the query and sets `closed`.
  getCandles: async (instrument, timeframe, { from, to, limit }) => fetchBarsSomehow(instrument.symbol, timeframe, from, to, limit),
});
console.log((await checkProvider(vendor, 'EUR/USD')).ok); // fix the wrapper until this is true
const data = combineProviders({ providers: [new BinanceProvider(), new KrakenProvider()] }); // Kraken if Binance fails
console.log(await compareCandles([new BinanceProvider(), { provider: new KrakenProvider(), instrument: 'BTC/USD' }], 'BTC/USDT', '1h'));
```

- Use only sources the trader has the right to use, through their official API or the trader's own files.
- On the command line, put the definition as the default export of a `.mjs` file and pass `--plugin file.mjs` (see `examples/plugin-csv-candles.mjs` in the package): `tickwire check-provider vendor EUR/USD 1h --plugin vendor.mjs`.
- `tickwire compare BTC/USD 1h binance:BTC/USDT coinbase kraken --since 3d` shows how far sources drift apart before you rely on one.
- A broker's trade history: `registerFillSource('my-broker', async ({ from, to }) => fills)`, then `importFills('my-broker')`.

## Learn a trader's strategy

The trader's history tells you how they actually trade. Import it, rebuild the round trips, put every entry and exit back in its market context, then ask the trader about the patterns you see.

**1. Import the fills.** With the trader's own read-only API key, or from a CSV export of their venue.

```ts
import { importFills, fillsFromCsv } from 'tickwire';
const fills = await importFills('kraken', { from: '2y' });              // KRAKEN_API_KEY / KRAKEN_API_SECRET
// importFills('binance', { instruments: ['BTC/USDT', 'ETH/USDT'] })    BINANCE_API_KEY / BINANCE_API_SECRET
// importFills('binance-convert')                                       same key: Binance Convert conversions
// importFills('coinbase', { instruments: ['BTC/USD'] })                COINBASE_API_KEY / _SECRET / _PASSPHRASE
// importFills('alpaca', { from: '1y' })                                APCA_API_KEY_ID / APCA_API_SECRET_KEY
const { fills: fromFile, skipped } = fillsFromCsv(await readFile('trades.csv', 'utf8')); // node:fs/promises
```

Shell: `tickwire trades import kraken --since 2y --format csv > trades.csv` saves them once.
- Ask for a **read-only** key. Never ask for a key that can trade or withdraw for this.
- Binance: many retail traders buy and sell through **Convert** in the app, not through spot orders, so `binance` finds nothing. Import `binance-convert` too and merge with `sortFills([...spot, ...converted])`. Each conversion is a fill on a pair with a usual quote (`USDT`, `USDC`, `EUR`…); pass `instruments` to keep some pairs only.
- CSV: Binance, Coinbase and Kraken exports are recognized by their headers. Other files are matched by usual column names. Pass `mapping: { time: 'When', size: 'Qty' }` when that fails, and `instrument: 'AAPL'` for a per-symbol file. Times without a zone are read as UTC (`utcOffsetMinutes` otherwise). Check `skipped`.

**2. Rebuild round trips.**

```ts
import { roundTrips } from 'tickwire';
const { trips, open, unmatched } = roundTrips(fills);
```

- A trip goes from flat to long or short and back to flat on one instrument. It holds the entries, the exits, the average prices, `pnl` net of fees, `return`, `durationMs` and `maxSize`.
- Crypto is long only by default (spot). A sell with no position goes to `unmatched`: the coins were bought before the history starts. Use `allowShort: true` for a margin account.
- Fees in the quote or base currency are counted. Other fee assets (BNB…) are counted in `unpricedFees`; pass `feeValue` to price them.
- BTC bought with USDT and sold for USDC makes two separate positions. Merge them first if that is what happened.

**3. Add the market context.**

```ts
import { loadTripContext, FileStore, defaultCacheDir } from 'tickwire';
const rich = await loadTripContext(trips, { timeframe: '1h', timeZone: 'Europe/Paris', store: new FileStore(await defaultCacheDir()) });
console.log(rich[0].context.entry); // trend, closeVsSma50, rsi14, atrPct, distToRangeHigh, distToPrevDayHigh, hour, weekday, volumeRatio…
```

- Features only use candles closed before the fill: no look-ahead.
- `context.mae` and `context.mfe` describe what happened during the trip. They are outcomes: never use them to explain an entry.
- Candles come from the trip's venue. For CSV fills from another source, pass `provider`.
- Kraken only serves its latest 720 candles. For older Kraken trips, read another venue: `provider: (inst) => ({ provider: new CoinbaseProvider(), instrument: inst })`. A context with `bars: 0` means no candles were found.
- For a trader who holds for minutes, use `15m` or `5m`. For one who holds for days, use `4h` or `1d`.

**4. Find patterns, then check them on trips you did not look at.**

```ts
import { chronologicalSplit, groupBy, bucket, summarize } from 'tickwire';
const { train, test } = chronologicalSplit(rich, 0.3);
console.table(groupBy(train, 'context.entry.hour', { minCount: 20 }));
console.table(groupBy(train, (t) => bucket(t.context.entry.rsi14, [30, 50, 70])));
const rule = (t) => t.side === 'long' && t.context.entry.trend === 'up';
console.log(summarize(test.filter(rule)), summarize(test.filter((t) => !rule(t))));
```

- `summarize` gives the win rate, average win and loss, expectancy, profit factor and P&L per quote currency. It is computed on `return` by default, so instruments are comparable.
- Form hypotheses on `train` only, then check them on `test`. A pattern that does not hold on `test` is noise.
- Ignore groups under about 20 trips.
- Ask before you conclude: "Most of your winning longs start above the 50-hour average after 10:00. Is that a rule of yours?" The trader confirms or corrects. Write the confirmed rules down: they become watchers and a backtest.

Full script: [`examples/learn-strategy.mjs`](../examples/learn-strategy.mjs). The importers follow each venue's documented API. They are tested against the documentation's examples, not yet against live accounts: if one fails on a real account, report the error message.

## Errors

Every error extends `TickwireError`:
- `RateLimitError`: wait `retryAfterMs`, then retry.
- `AuthenticationError`: the key is missing or was rejected. Ask the user.
- `NotSupportedError`: this provider does not offer that timeframe or market.

On the command line, errors are JSON on stderr. The exit code is 2 for a bad argument and 1 for any other error.
