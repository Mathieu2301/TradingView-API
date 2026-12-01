# TickWire for agents

This guide is for AI agents that use TickWire on their own computer. Write short TypeScript scripts and run them with `bun script.ts`, or with Node 22+ (`node script.mjs`). Use `tickwire` on the command line for quick lookups.

Install with `npm install tickwire` (or `bun add tickwire`); the `tickwire` command comes with it (`npx tickwire --help`).

## Rules

- **Only official provider APIs, used with the user's own access.**
  - Binance, Coinbase and Kraken market data needs no key.
  - Alpaca needs the user's key in `APCA_API_KEY_ID` and `APCA_API_SECRET_KEY`.
  - Data is for the user's own use: never redistribute it. Each provider's terms are in [providers.md](providers.md).
- **Instruments.** Crypto pairs are written `BASE/QUOTE` (`BTC/USDT` on Binance, `BTC/USD` on Coinbase and Kraken). Stocks are written by ticker (`AAPL`, Alpaca).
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

## Errors

Every error extends `TickwireError`:
- `RateLimitError`: wait `retryAfterMs`, then retry.
- `AuthenticationError`: the key is missing or was rejected. Ask the user.
- `NotSupportedError`: this provider does not offer that timeframe or market.

On the command line, errors are JSON on stderr. The exit code is 2 for a bad argument and 1 for any other error.
