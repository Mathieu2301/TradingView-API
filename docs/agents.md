# TickWire for agents

This guide is for AI agents that use TickWire on their own computer. Write short TypeScript scripts and run them with `bun script.ts`, or with Node 22+ (`node script.mjs`). Use `tickwire` on the command line for quick lookups.

Install with `npm install tickwire` (or `bun add tickwire`); the `tickwire` command comes with it (`npx tickwire --help`).

## Rules

- **Only official provider APIs, used with the user's own access.**
  - Binance, Coinbase and Kraken market data needs no key.
  - Alpaca needs the user's key in `APCA_API_KEY_ID` and `APCA_API_SECRET_KEY`.
  - Interactive Brokers (`ibkr`) needs the user's own Client Portal Gateway running and logged in on the same machine (see below). Never try to log in for them.
  - OANDA (`oanda`, forex and gold) needs the user's own personal access token: `OANDA_PRACTICE_TOKEN` (practice, the default) or `OANDA_LIVE_TOKEN`. Never share it or show OANDA prices to anyone but the user.
  - Importing the trader's own history needs their read-only key for that venue (see below).
  - Data is for the user's own use: never redistribute it. Each provider's terms are in [providers.md](providers.md).
- **Instruments.** Crypto pairs are written `BASE/QUOTE` (`BTC/USDT` on Binance, `BTC/USD` on Coinbase and Kraken). Stocks are written by ticker (`AAPL`, Alpaca). Forex and gold on OANDA: `EUR/USD`, `XAU/USD`. For your own sources: forex pairs are `instrument('EUR/USD', { assetClass: 'forex' })`, futures `ES@2026-12` (root and contract month; `ES` alone is the source's continuous contract). Shorts are allowed by default on stocks, forex and futures, not on crypto.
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

## Interactive Brokers (stocks and futures)

The user runs IBKR's Client Portal Gateway (Java) on their machine and logs in at `https://localhost:5000` in a
browser, with two-factor authentication. **That login is theirs: never automate it, never ask for their password.**
IBKR ends the session every night (around midnight New York time for US accounts); they log in again.

```sh
tickwire ibkr status            # logged in? which account? paper or not?
tickwire ibkr keepalive &       # keeps the session open (one call a minute)
tickwire ibkr futures ES        # live ES contracts: ES@2026-12, ES@2027-03...
tickwire candles ibkr ES@2026-12 5m --since 2d
tickwire quote ibkr NQ@2026-12
```

```ts
import { IbkrGateway, IbkrProvider, IbkrPaperBroker, guard } from 'tickwire';
const gateway = new IbkrGateway();                  // one per process: share it
const ibkr = new IbkrProvider({ gateway });
const stopKeepAlive = gateway.keepAlive();          // in long-running scripts
const es = await ibkr.getCandles('ES@2026-12', '1h', { limit: 200 });
const q = await ibkr.getQuote('GC@2027-02');        // q.availability: 'realtime' | 'delayed' | 'not_subscribed'...
```

- `AuthenticationError` means nobody is logged in to the gateway (or the nightly reset happened): ask the user to
  log in, then retry. A network error saying nothing is listening means the gateway is not started.
- Futures are `ROOT@YYYY-MM`, the month the contract expires (right for ES, NQ, GC). `ES` alone is the nearest
  contract, which changes at each roll: write the month in anything you store. Other instruments need their
  conid as `native` (`tickwire ibkr search <name>`).
- Without market data subscriptions, quotes and candles may be delayed (US futures: 10 minutes). Check
  `availability` before treating a price as live, and tell the user.
- Keep to IBKR's limits: one history call per 1.25 s is enforced for you, so fetch only what you need.

## OANDA (forex and gold)

The trader generates a personal access token in their OANDA account ("Manage API Access") and puts it in
`OANDA_PRACTICE_TOKEN` (fxTrade Practice, play money) or `OANDA_LIVE_TOKEN` (the real account). Market data works
with either; practice is the default (`OANDA_ENVIRONMENT=live` or `environment: 'live'` switches).

```sh
tickwire oanda account                  # which account, balance, NAV, margin available
tickwire oanda instruments --type METAL # XAU_USD, XAG_USD...
tickwire candles oanda EUR/USD 15m --since 2d
tickwire quote oanda XAU/USD
tickwire trades import oanda-practice --since 90d   # oanda: the live account
```

```ts
import { OandaProvider, OandaPracticeBroker, guard } from 'tickwire';
const oanda = new OandaProvider();                    // OANDA_PRACTICE_TOKEN
const gold = await oanda.getCandles('XAU/USD', '1h', { limit: 200 });
const fx = guard(new OandaPracticeBroker(), {
  instruments: ['EUR/USD', 'XAU/USD'],
  maxOrderNotional: 20_000,   // in the quote currency: USD here
  maxOrderSize: 10_000,       // units of the base: euros, ounces of gold
  allowShort: true,           // selling a pair you do not hold is ordinary in forex
  dailyLossLimit: 200,
});
await fx.placeOrder({ instrument: 'EUR/USD', side: 'sell', size: 5000 });
```

- Sizes are units of the base currency (1 000 units of `EUR/USD` = 1 000 euros), whole units on currency pairs.
  Market orders are fill-or-kill: when the market is closed (Friday evening to Sunday evening, New York time) they
  come back `canceled`, nothing is left on the book.
- Candles are aligned on UTC like every source, not on OANDA's 17:00 New York day; `volume` is a tick count.
- OANDA's licence asks that automated trading be tested on practice first and never left unattended, and treats
  arbitrage, scalping and pip-hunting as unauthorized: stay on the trader's own rules, on practice until they move.
- `oanda-live` trades the real account under the live limits (below), with `OANDA_LIVE_TOKEN`.

## Orders on a paper account

Sandboxes: an Alpaca paper account (`alpaca-paper`), the Binance Spot Test Network (`binance-testnet`) and an
Interactive Brokers paper account (`ibkr-paper`) and an OANDA fxTrade Practice account (`oanda-practice`). No real money is involved. Real-money brokers exist too
(see [Orders with real money](#orders-with-real-money)); the guard refuses them unless the trader turned them on.

Your role does not change. You assist a trader who trades by hand: practise the trader's confirmed rules on
paper, show them what you would have done, and only place an order when they asked for it, within the limits
they set. Never present a paper result as advice.

**1. Ask the trader for their limits, and write them down.** Every order goes through `guard()`, and the guard
needs at least the instruments you may trade and the largest order value:

```ts
import { AlpacaPaperBroker, guard } from 'tickwire';
const broker = guard(new AlpacaPaperBroker(), {   // APCA_API_KEY_ID / APCA_API_SECRET_KEY of the PAPER account
  instruments: ['AAPL', 'BTC/USD'],
  maxOrderNotional: 500,      // per order, in the quote currency
  maxPosition: 20,            // per instrument after the order, open orders included (base units)
  dailyLossLimit: 200,        // past this loss today, only orders that reduce a position go through
  maxOrdersPerDay: 10,
  confirm: async (p) => askTheTrader(p), // optional: your own way to get a yes
});
const r = await broker.placeOrder({ instrument: 'AAPL', side: 'buy', size: 2, limitPrice: 190, clientOrderId: 'aapl-breakout-1204' });
// r.status: 'placed' (r.order), 'existing' (that clientOrderId was already sent), or 'dry_run'
```

- A refused order throws `OrderRefusedError`, with `reason`: `instrument`, `notional`, `size`, `position`,
  `short`, `daily_loss`, `daily_orders`, `price_unknown`, `not_confirmed`, `kill_switch` or `live`. Tell the
  trader which limit stopped it. Never change the limits yourself to get an order through.
- **Give every order a `clientOrderId` you can rebuild** (the setup and the day, for example). If your script
  restarts and places the same order again, the guard returns the first one instead of sending a second.
- `dryRun: true` (or `broker.preview(request)`) runs every check and sends nothing. On Binance it also asks
  the exchange to validate the order. Use it to show the trader what would happen.
- Market orders are valued at the current ask (buy) or bid (sell), limit orders at their limit price.
  Shorting is off unless `allowShort: true`, and never allowed on crypto.

**2. Kill switch.** `broker.kill('reason')` refuses every new order, in every script that shares the state
directory, and cancels the open orders of that broker. `broker.resume()` releases it. Use it the moment the
trader says stop, or when something looks wrong. Shell: `tickwire kill alpaca-paper binance-testnet`, then
`tickwire resume`.

**3. Read the account.** `broker.broker` is the raw broker: `getAccount()`, `getPositions()`,
`listOrders({ status: 'open' })`, `cancelOrder({ id })`, and `fills({ from: '1d' })`, which returns the same
`Fill` shape as `importFills`, so `roundTrips` and `summarize` work on paper trades too. Every decision is
written to `journal.jsonl` in the state directory (`$TICKWIRE_STATE`, default `~/.local/state/tickwire`).

**Interactive Brokers paper (`ibkr-paper`):**
- The gateway must be logged in with the **paper** username. TickWire checks with IBKR that the account is a
  paper account before every order or account call, and refuses a live one (`reason: 'live'`).
- Futures orders need the contract: `ES@2026-12`, not `ES`. Their value is price × multiplier × size (one ES
  contract at 6 800 is 340 000): set `maxOrderNotional` and `maxPositionNotional` with that in mind, and
  `maxPosition` in contracts.
- Sizes are shares or contracts (no `notional`); time in force `day`, `gtc` or `ioc`.
- IBKR may ask to confirm an order. TickWire confirms by default; pass `onReply: (messages) => …` to show the
  messages to the trader or refuse.
- Share one gateway: `new IbkrPaperBroker({ gateway })` with the `IbkrGateway` your provider uses.

**Binance testnet:**
- The keys come from testnet.binance.vision (`BINANCE_TESTNET_API_KEY`, `BINANCE_TESTNET_API_SECRET`). The
  trader's real Binance key does not work there, and TickWire never reads it for orders.
- Prices and order books are the testnet's own, not the real market's. The account is reset about once a
  month without notice.
- Spot has no positions: each balance is reported as one, and the account comes with free balances in many
  assets. Take them into account in `maxPosition`.
- The testnet is for testing your order logic, not a basis for trading (its terms).

Shell: `tickwire order place alpaca-paper AAPL buy 2 --price 190` (or `ibkr-paper ES@2026-12 buy 1 --price 6750`) is a dry run; add `--submit` to send. The limits
come from `--guard limits.json` or `~/.local/state/tickwire/guard.json`. Also `tickwire account`, `positions` and
`orders <broker>`.

## Orders with real money

`alpaca-live`, `binance-live`, `ibkr-live` and `oanda-live` place orders on the trader's real account. They work like the
sandbox brokers, with three differences:

- **The trader turns it on, never you.** The guard refuses a live broker unless the limits contain
  `live: true`, a `dailyLossLimit` and a `maxOrderSize`. Never add `live: true` yourself, never raise a limit to
  get an order through, and never move a script from a sandbox to a live broker without the trader asking.
- **Keys of their own.** `ALPACA_LIVE_API_KEY_ID` / `ALPACA_LIVE_API_SECRET_KEY` (a live Alpaca trading key),
  `BINANCE_TRADE_API_KEY` / `BINANCE_TRADE_API_SECRET` (a Binance key with spot trading enabled; the read-only
  `BINANCE_API_KEY` used for imports is never used for orders), `OANDA_LIVE_TOKEN` (never the practice token's
  variable), and for IBKR the gateway logged in with the live username. The trader creates them; ask them to restrict the key to their IP where the venue allows it, and
  never to enable withdrawals.
- **No confirmation by default.** Once the limits are set, orders inside them go out without a question. Pass
  `confirm` if the trader wants to approve each one. Test the same script with `dryRun: true` (or on the
  sandbox) first.

```ts
import { AlpacaLiveBroker, guard } from 'tickwire';
const broker = guard(new AlpacaLiveBroker(), {
  live: true,                 // set by the trader
  instruments: ['AAPL'],
  maxOrderNotional: 500,
  maxOrderSize: 5,
  dailyLossLimit: 100,
  maxOrdersPerDay: 5,
});
```

The kill switch (`broker.kill()`, `tickwire kill alpaca-live`) works the same and stops every guard sharing the
state directory, sandbox and live. Report every live order to the trader. Losses are real: TickWire gives no
advice and no guarantee, and the trader is responsible for every order sent from their account.

## Solana wallets and swaps

Read a wallet from public chain data, no key needed: `solanaBalances({ address })` (SOL and every token, valued
in USD with Jupiter's prices) and `importFills('solana', { address })` (its swaps as fills, ready for `roundTrips`,
`loadTripContext` and the summaries). Shell: `tickwire solana balances --address <wallet>`,
`tickwire trades import solana --address <wallet> --since 90d`. The address can also come from
`SOLANA_WALLET_ADDRESS`; the RPC from `SOLANA_RPC_URL` (default: the public mainnet endpoint, rate limited).

**Tokens by mint, never by ticker.** Anyone can create a token called USDC. The built-in names (SOL, USDC, USDT,
PYUSD, JITOSOL, MSOL, BSOL, JUP, BONK, WIF) map to their official mints; any other token is given by its mint, or
named by the trader with `tokens: { NAME: '<mint>' }` (`--tokens NAME=<mint>`, `TICKWIRE_SOLANA_TOKENS`). Never look
a mint up by its ticker on your own and trade it.

Swaps go through Jupiter (Metis routing) and the guard, which needs the mints both sides may touch:

```ts
import { guard, SolanaBroker, SOL_MINT, USDC_MINT } from 'tickwire';
const broker = guard(new SolanaBroker({ address: 'TRADER_WALLET' }), {
  instruments: ['SOL/USDC'],
  allowedMints: [SOL_MINT, USDC_MINT], // required on chain
  maxOrderNotional: 50,
  dailyLossLimit: 25,
  maxSlippageBps: 50,                 // default 50 (0.5 %)
  maxPriorityFeeLamports: 100_000,    // default 0.0001 SOL per transaction
  maxPriceImpactBps: 100,             // default 1 %, against Jupiter's reference price
});
const r = await broker.placeOrder({ instrument: 'SOL/USDC', side: 'buy', notional: 20 });
// r.order.transaction.unsigned: base64 transaction for the trader to sign in their wallet within about a minute
```

- **`solana` (default) never moves funds.** It builds the swap, checks it (only the wallet signs; only the
  System, Token, Token-2022, Associated Token, Compute Budget, Memo and Jupiter programs are called; amount,
  slippage, priority fee and route price within the limits), simulates it on mainnet, and returns it unsigned.
  The trader signs and sends it from their own wallet (MetaMask, Phantom…). Nothing happens if they don't.
- **`solana-live` signs with a hot wallet.** Its key comes from `SOLANA_HOT_WALLET_KEY` (a `solana-keygen` JSON
  array or a base58 key), never from a file in the project, and is never logged. It needs the same limits as the
  other live brokers: `live: true`, `dailyLossLimit` and `maxOrderSize`, set by the trader. The signed bytes are
  simulated with their signature before being sent, then resent until confirmed or expired. **Ask the trader for
  a dedicated wallet holding small funds, never their main wallet.**
- Market swaps only: a buy spends a fixed `notional` of the quote, a sell a fixed `size` of the base. Each
  transaction carries a memo `tickwire:<clientOrderId>`, so `getOrder({ clientOrderId, instrument })` finds a swap
  that landed even after a restart.
- `dryRun: true` builds and simulates (with the signature on `solana-live`) and sends nothing. The kill switch
  works as everywhere; on `solana` it drops the prepared transactions it still holds.
- Refusals come back as `OrderRefusedError` with `reason` `mint`, `slippage`, `price_impact`, `simulation` or
  `transaction`, and are written to the journal.

## Errors

Every error extends `TickwireError`:
- `RateLimitError`: wait `retryAfterMs`, then retry.
- `AuthenticationError`: the key is missing or was rejected. Ask the user.
- `NotSupportedError`: this provider does not offer that timeframe or market.
- `OrderRefusedError`: the guard refused an order (`reason`), a live broker without `live: true`, or a swap that
  failed its checks or its simulation. Nothing was sent.

On the command line, errors are JSON on stderr. The exit code is 2 for a bad argument and 1 for any other error.
