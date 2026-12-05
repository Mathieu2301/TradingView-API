# Providers

TickWire only talks to official, documented market data APIs. It hosts nothing and redistributes no data:
each user's own machine connects directly to the provider, with that user's own access, and **each user is
bound by the provider's terms**. TickWire is not affiliated with, endorsed or sponsored by any of the
providers below; their names and marks belong to their owners.

The summaries below were checked on 2026-12-01. They are not legal advice and terms change: read the
linked documents yourself before using a provider, and in particular before building anything that other
people will use.

| Provider | Key | Assets | `getCandles` timeframes | Streams | Client-side default budget |
|---|---|---|---|---|---|
| `BinanceProvider` | none | crypto spot | 1s 1m 3m 5m 15m 30m 1h 2h 4h 6h 8h 12h 1d 3d 1w 1M | trades, klines | 3 000 weight/min (Binance allows 6 000) |
| `CoinbaseProvider` | none | crypto spot | 1m 5m 15m 1h 6h 1d | trades; candles built locally from trades | 8 req/s (Coinbase allows 10, burst 15) |
| `KrakenProvider` | none | crypto spot | 1m 5m 15m 30m 1h 4h 1d 1w 15d (latest 720 only) | trades, OHLC | 1 req/s, burst 3 |
| `AlpacaProvider` | free Alpaca key | US stocks | 1-59m, 1-23h, 1d, 1w, 1/2/3/4/6/12M | trades, 1-minute bars | 180 req/min (free plan allows 200) |
| `IbkrProvider` | your IBKR login, through your own Client Portal Gateway | stocks, futures (`ES@2026-12`), anything by conid | 1m 2m 3m 5m 10m 15m 30m 1h 2h 3h 4h 8h 1d 1w 1M | candles polled from history | 8 req/s overall (IBKR allows 10), history 1 call per 1.25 s, orders and trades 1 per 5.2 s |
| `OandaProvider` | your OANDA personal access token (practice or live) | forex (`EUR/USD`), metals (`XAU/USD`), the CFDs your account offers | 5s 10s 15s 30s 1m 2m 4m 5m 10m 15m 30m 1h 2h 3h 4h 6h 8h 12h 1d 1w 1M | candles polled | 20 req/s (OANDA allows 120 per IP) |

Every provider retries network errors, 5xx and 429 answers with backoff (honouring `Retry-After`), never
retries a ban, and reconnects WebSocket streams with exponential backoff. You can lower the budgets with the
`rateLimit` option; do not raise them above the provider's documented limits.

## Binance

- **Endpoints:** `https://api.binance.com` (`GET /api/v3/klines`, weight 2, up to 1 000 candles per call;
  `GET /api/v3/ticker/24hr`, weight 2) and `wss://stream.binance.com:9443/ws/<symbol>@trade` /
  `@kline_<interval>`. A market-data-only host, `https://data-api.binance.vision`, can be set with `baseUrl`.
- **Limits:** 6 000 request weight per minute per IP. Over it, Binance answers 429, then 418 (IP ban from
  2 minutes to 3 days) if requests continue. WebSocket connections last at most 24 hours (TickWire
  reconnects), 5 incoming messages per second, 300 connections per 5 minutes per IP.
- **Terms:** [Binance Terms of Use](https://www.binance.com/en/terms) and the
  [list of prohibited countries](https://www.binance.com/en/legal/list-of-prohibited-countries).
  The licence covers non-commercial personal or internal business use. Commercial uses of Binance market
  data (trading services, data feeds, apps that profit from the data) need Binance's written consent.
  Persons in or tied to the United States, and residents of Canada and the Netherlands, among others,
  are not eligible, and using a VPN to get around this is forbidden. Binance.US is a separate company with
  its own terms; its endpoints can be set with `baseUrl` and `wsUrl` if you are eligible there.
  The `data-api.binance.vision` host may also fall under the
  [Binance Vision terms](https://data.binance.vision/Binance_Vision-Terms_of_Use.pdf) (CC BY-NC-SA 4.0).
- **API docs:** <https://developers.binance.com/docs/binance-spot-api-docs>

## Coinbase Exchange

- **Endpoints:** `https://api.exchange.coinbase.com` (`/products/{id}/candles`, at most 300 candles per
  call; `/products/{id}/book?level=1`; `/products/{id}/ticker`) and `wss://ws-feed.exchange.coinbase.com`
  (`matches` and `heartbeat` channels, which need no authentication).
- **Limits:** public REST endpoints, 10 requests per second per IP with bursts of 15. WebSocket: subscribe
  within 5 seconds of connecting (TickWire does it on open).
- **Terms:** the [Coinbase Market Data Terms of Use](https://www.coinbase.com/legal/market_data) cover all
  market data Coinbase makes available. Use is for your own or your organisation's **personal or research
  purposes**; the data may not be used to build an application for end users other than you, and may not
  be redistributed, displayed or disseminated outside your organisation, used as a benchmark, or used to
  train AI models, without Coinbase's written consent. The
  [Developer Platform terms](https://www.coinbase.com/legal/developer-platform/terms-of-service) also apply
  to its developer tools.
- **API docs:** <https://docs.cdp.coinbase.com/exchange/>

## Kraken

- **Endpoints:** `https://api.kraken.com/0/public/OHLC` and `/0/public/Ticker`, and
  `wss://ws.kraken.com/v2` (`trade` and `ohlc` channels).
- **History:** the OHLC endpoint only returns the 720 most recent candles of a timeframe, whatever the
  requested start; TickWire never pretends otherwise (`capabilities.maxHistoryCandles`).
- **Limits:** about one public REST call per second per IP (and per pair for OHLC); errors
  `EAPI:Rate limit exceeded` become `RateLimitError`. About 150 WebSocket connection attempts per 10 minutes
  per IP, then a 10-minute ban: keep the default reconnection backoff.
- **Terms:** the [Kraken Terms of Service](https://www.kraken.com/legal/global-terms) allow use of Kraken's
  content only for your own benefit, forbid redistribution and commercial exploitation, and their section 9
  forbids developing third-party applications that interact with Kraken's content without Kraken's prior
  written consent. Read it before using this provider. Kraken does not serve some countries and US states
  (see its [geographic restrictions](https://support.kraken.com/articles/360001368823-geographic-restrictions)).
- **API docs:** <https://docs.kraken.com/api-reference/>

## Alpaca

- **Access:** create an Alpaca account, generate API keys, and set `APCA_API_KEY_ID` and
  `APCA_API_SECRET_KEY` (or pass `keyId` and `secretKey`). Keys are only sent to Alpaca.
- **Endpoints:** `https://data.alpaca.markets/v2/stocks/{symbol}/bars` (paged with `next_page_token`) and
  `/snapshot`, and `wss://stream.data.alpaca.markets/v2/iex` (or `/sip` with `feed: 'sip'` on a paid plan).
- **Limits (free plan):** IEX feed only for real time, 200 historical calls per minute, 30 streamed symbols,
  and usually a single stream connection per account (a second one fails with error 406). Full-market (SIP)
  history is only available for data older than 15 minutes without a subscription.
- **Terms:** [Alpaca Terms and Conditions](https://files.alpaca.markets/disclosures/library/TermsAndConditions.pdf):
  personal, non-commercial use; making the service available to others through your own application
  requires 30 days' written notice to Alpaca; Alpaca data may not be redistributed.
- **API docs:** <https://docs.alpaca.markets/docs/about-market-data-api>

## Interactive Brokers

Checked on 2026-12-04 against the [IBKR Web API documentation](https://www.interactivebrokers.com/docs/web-api/).

- **Access:** an IBKR Pro account (not Lite), funded. Individual accounts reach the Web API only through the
  **Client Portal Gateway**, a small Java program from IBKR that you run on your own machine. Start it, open
  `https://localhost:5000` in a browser on that machine and log in (two-factor authentication). IBKR does not
  support automated logins and TickWire never automates it: the session lasts until IBKR resets it at midnight
  (New York, Zug or Hong Kong time, depending on the account), then you log in again. Keep it alive with
  `gateway.keepAlive()` or `tickwire ibkr keepalive` (one `/tickle` a minute). The gateway uses a self-signed
  certificate: TickWire accepts it for `localhost` and `127.x.x.x` only, and refuses a gateway on another host.
  `IBKR_GATEWAY_URL` changes the address (default `https://localhost:5000/v1/api`), `IBKR_ACCOUNT_ID` the account.
- **Instruments:** stocks by ticker (`AAPL`, US listing preferred); futures by root and month of expiry
  (`ES@2026-12`, `NQ@2027-03`, `GC@2027-02`), or `ES` alone for the nearest contract that has not expired.
  The month is the month the contract expires, which for ES, NQ and GC is also its contract month; for
  contracts that expire the month before (CL, for example) give the full date (`CL@2027-01-20`) or the conid.
  Anything else (forex, options, other venues) by conid: `instrument('EUR/USD', { assetClass: 'forex', native: '12087792' })`;
  `tickwire ibkr search EUR --type CASH` finds it.
- **Endpoints:** `/iserver/auth/status`, `/iserver/accounts`, `/trsrv/stocks`, `/trsrv/futures`,
  `/iserver/secdef/search`, `/iserver/contract/{conid}/info`, `/iserver/marketdata/history` (1 000 points per
  call, paged with `startTime` and `direction`), `/iserver/marketdata/snapshot` (the first call for a contract
  only opens the feed; TickWire asks again), `/tickle`. Live candles are polled from the history endpoint
  (every 15 to 60 s): the gateway's WebSocket is not used.
- **Market data:** real-time data needs IBKR market data subscriptions on the username, which need at least
  USD 500 of equity, plus the "Market Data API Acknowledgement" signed in Client Portal. Without them IBKR sends
  delayed data where it offers it (US futures 10 minutes late) and nothing where it does not.
  `getQuote()` returns `availability` (`realtime`, `delayed`, `frozen`, `not_subscribed`) so you can tell.
- **Limits:** 10 requests per second overall (a 429 puts the IP in a penalty box for 10 to 15 minutes), history
  50 calls per minute, orders, trades and portfolio accounts 1 call per 5 seconds. TickWire stays under each.
- **Terms:** the Web API is available to IBKR clients at no cost; market data stays under each exchange's
  subscriber agreement (personal use for non-professionals) and must not be redistributed.
  [Web API](https://www.interactivebrokers.com/docs/web-api/) ·
  [Market data subscriptions](https://www.interactivebrokers.com/en/pricing/research-news-marketdata.php)

## OANDA

Checked on 2026-12-05 against the [OANDA v20 REST reference](https://developer.oanda.com/rest-live-v20/introduction/)
and the API License Agreements of OANDA Corporation (US), OANDA Europe (UK), OANDA Europe Markets (Malta) and OANDA
Australia.

- **Access:** an OANDA account that offers the v20 API, and a personal access token generated in its "Manage API
  Access" page (you accept OANDA's API License Agreement there). Practice tokens open fxTrade Practice accounts
  (free play money; who may open one depends on the country of residence), live tokens the real account. Set
  `OANDA_PRACTICE_TOKEN` and/or `OANDA_LIVE_TOKEN`; when a token has several accounts, `OANDA_PRACTICE_ACCOUNT_ID`
  or `OANDA_LIVE_ACCOUNT_ID`. The `oanda` provider uses practice unless `environment: 'live'` or
  `OANDA_ENVIRONMENT=live`. Some OANDA entities (OANDA Global Markets, OANDA TMS in the EU) do not offer the v20 API.
- **Instruments:** pairs written `BASE/QUOTE`: `EUR/USD`, `USD/JPY`, gold `XAU/USD`, silver `XAG/USD`, and CFDs
  such as `SPX500/USD` where the account offers them. Any OANDA name can be passed as `native` (`DE30_EUR`).
  `provider.instruments('METAL')` or `tickwire oanda instruments` lists what the account can trade.
- **Candles:** `GET /v3/accounts/{id}/instruments/{instrument}/candles`, up to 5 000 per call, aligned on UTC
  (`alignmentTimezone=UTC`, `dailyAlignment=0`, `weeklyAlignment=Monday`) so days start at 00:00 UTC like every
  other TickWire source, not at OANDA's default 17:00 New York. Mid prices by default (`price: 'bid' | 'ask'` for
  the others). `volume` is OANDA's tick count (number of price updates), not a traded volume. Forex closes from
  Friday evening to Sunday evening (New York time): no candles then.
- **Quotes:** `GET /v3/accounts/{id}/pricing`: best bid and ask with their liquidity, and `tradeable`.
- **Limits:** 120 requests per second per IP address (HTTP 429 beyond), 20 open streams, 2 new connections per
  second. TickWire stays at 20 requests per second.
- **Terms:** the API License Agreements expressly license building your own interface, retrieving rates, reading
  account and transaction history, and automated trading on practice or live, for your **internal use only**. Each
  user needs their own token: never share a token, embed one in an app, or let other people use your account
  through TickWire. OANDA prices must not be redistributed or shown to others (US §3.2(i) and §13, UK cl. 4.3(d)
  and 18). OANDA asks that automated trading be tested on practice first and not be left unattended, and counts
  arbitrage, scalping and pip-hunting strategies as unauthorized activity. TickWire is not affiliated with OANDA;
  OANDA and fxTrade are OANDA's marks. The fixtures in this repository are made up, not OANDA data.
  [v20 API](https://developer.oanda.com/rest-live-v20/introduction/) ·
  [Best practices and limits](https://developer.oanda.com/rest-live-v20/best-practices/) ·
  [Legal documents](https://www.oanda.com/us-en/legal/)

## Solana and Jupiter

| What | Endpoint | Access |
|---|---|---|
| Wallet balances, swap history, simulation, sending | Solana JSON-RPC, `SOLANA_RPC_URL` (default `https://api.mainnet.solana.com`) | public endpoint, or your own RPC provider's URL |
| Prices (`jupiter` provider, wallet valuation, route checks) | `https://api.jup.ag/price/v3` | keyless, or your own free key in `JUPITER_API_KEY` |
| Swap routes and instructions | `https://api.jup.ag/swap/v2/build` (Metis routing, no Jupiter swap fee) | same |

- **Rate limits.** The public Solana endpoints allow about 100 requests per 10 s per IP (40 per method) and are
  not meant for production: TickWire stays at 3 per second there, 10 per second on another URL. Jupiter allows
  about one request every 2 s without a key and one per second with a free key; TickWire paces itself accordingly.
- **Terms.** Jupiter's API is offered under its own SDK & API License Agreement: each user calls it with their
  own access, the swap routing is labelled "Metis", and apps that show Jupiter's results are asked to credit
  "Powered by Jupiter". TickWire redistributes nothing; you are bound by those terms when you use it.
- **Networks.** Jupiter routes on mainnet only, so swaps refuse an RPC serving devnet or testnet (checked by
  genesis hash). Reading balances and history works on any cluster.
- **What is signed.** `solana` returns unsigned transactions; `solana-live` signs locally with the key in
  `SOLANA_HOT_WALLET_KEY` and sends through your RPC. Every transaction is simulated before it is returned or sent.
- `jupiter` gives `getQuote` only (a reference price from USD prices, bid = ask); it has no candles or streams.

## Your own sources

Any source of candles can be plugged in: a broker's API, a data vendor, your own files. You are responsible
for having the right to use that source, under its own terms.

- **`defineProvider({ id, timeframes, getCandles })`** turns a function that returns candles into a full
  `Provider`. Candles are then sorted, de-duplicated, trimmed to the query and marked `closed`. Without
  `streamCandles`, live candles come from polling `getCandles` (every sixth of the timeframe, between 5 s
  and 60 s; set `pollMs` to change it), so `liveCandles`, `watch`, the cache and trade context work with it.
  `getQuote` and `streamTrades` are optional; `capabilities.quotes`, `trades` and `polledCandles` say what is
  there. Throw tickwire errors (`NetworkError`, `RateLimitError`…) to keep retries working; anything else
  becomes a `ProviderError`.
- **`registerProvider(source)`** makes the id usable wherever an id is accepted (`createProvider`, trade context).
  On the command line, `--plugin ./file.mjs` (or `TICKWIRE_PLUGINS=a.mjs,b.mjs`) loads a file whose default
  export is a definition, or `{ providers, fillSources }`. Only files you name are loaded. A plugin needs no
  import from tickwire: see [examples/plugin-csv-candles.mjs](../examples/plugin-csv-candles.mjs).
- **`registerFillSource(venue, fn)`** adds a venue to `importFills` and `tickwire trades import`.
- **`checkProvider(provider, instrument)`** (`tickwire check-provider`) checks against the live source that it
  keeps the contract: ascending, aligned, consistent candles; `from`, `to` and `limit` honoured; stable history;
  timeframes and quotes as declared. Run it before trusting a new source.

### Several sources

- **`combineProviders({ providers, route })`**: one provider in front of several. `route` picks the source(s)
  per instrument; on a failure (network, rate limit, unknown symbol, unsupported timeframe) the next one is
  tried, and `onSource` tells which one answered. Each answer comes from a single source: prices are never
  averaged across venues. Live feeds use the first source able to serve them. With a cache, give each
  combination its own `id`, since its candles may come from different venues.
- **`compareCandles([a, b, …], instrument, timeframe)`** (`tickwire compare`) lines up the closed candles of
  several sources against the first: missing periods, close differences (mean, max, beyond a tolerance) and
  volume ratio. Venues differ a little on price and a lot on volume; a large price gap is a data problem.

### Adding a built-in provider

A built-in provider implements the `Provider` interface (`src/core/provider.ts`). Before adding one, check that
it offers an official, documented API whose terms allow use through a client library, note those terms here,
and record test fixtures from it with `scripts/record-fixtures.mjs` so that the test suite stays offline.

## Trade history (the trader's own account)

`importFills` and the per-venue importers read the trader's own executions with the trader's own key. Use a
**read-only** key: TickWire never places orders or moves funds with it. Each endpoint below was checked against
the venue's official API reference on 2026-12-01 (Binance Convert on 2026-12-02). The importers are tested
against the documentation's examples; Binance (signature) and Binance Convert were also run on a live account.

| Venue | Endpoint | Auth | Paging | Key permission |
|---|---|---|---|---|
| Binance | `GET /api/v3/myTrades` (weight 20) | `X-MBX-APIKEY` + HMAC-SHA256 `signature` | by trade id (`fromId`), 1 000 per page, one symbol at a time | reading only |
| Binance Convert | `GET /sapi/v1/convert/tradeFlow` (weight 3 000, UID) | same as Binance | 30-day windows (`startTime`/`endTime`), 1 000 per call; a fuller window is split | reading only |
| Coinbase Exchange | `GET /fills` | `CB-ACCESS-KEY/SIGN/TIMESTAMP/PASSPHRASE` (HMAC-SHA256) | `after` cursor from `CB-AFTER`, one product at a time | view |
| Kraken | `POST /0/private/TradesHistory` | `API-Key` + `API-Sign` (HMAC-SHA512 with a nonce) | `with_cursor` / `cursor.next`, 100 per page | Query closed orders & trades |
| Alpaca | `GET /v2/account/activities/FILL` | `APCA-API-KEY-ID` / `APCA-API-SECRET-KEY` | `page_token`, 100 per page; `paper: true` for paper accounts | (keys are account-wide) |
| OANDA (`oanda`, `oanda-practice`) | `GET /v3/accounts/{id}/transactions?type=ORDER_FILL`, then its `pages` (`transactions/idrange`) | `Authorization: Bearer` token | windows of a year (the endpoint's maximum), 1 000 ids per page | (tokens are account-wide: OANDA has no read-only token) |

Notes:
- Binance Convert: only completed conversions (`orderStatus` SUCCESS) are kept. A conversion becomes a fill on the
  pair whose quote comes first in `quoteAssets` (USD stablecoins, fiat, then BTC, ETH, BNB), with price = quote amount
  / base amount and fee 0 (Convert has no separate fee: its cost is in the quoted price). The walk starts on
  2019-01-01 unless `from` is set, about 100 calls for seven years; at 3 000 weight each against Binance's 180 000
  UID weight per minute, TickWire paces it to 40 calls a minute (about two and a half minutes). The fill `id` is the
  `quoteId`. Recurring buys and other Binance products (Auto-Invest, card purchases) are not imported.
- Coinbase: these are Coinbase Exchange keys. Coinbase Advanced (retail) accounts can import their fills
  from a CSV export instead.
- Kraken: fees are reported in the quote currency.
- Alpaca: fills carry no fee. Fees are separate activities, and crypto fees are posted at the end of the day.
- OANDA: a fill's price is `fullVWAP` (the average price of the whole fill), its fee the `commission` plus any
  guaranteed stop fee, in the account currency. The spread is in the price; financing (swap) is not a fill and is
  left out. Without `from`, the import starts when the account was opened.
- The same terms as for market data apply: the data is for the trader's own use.


## Paper and testnet orders

Sandbox brokers send orders to the sandbox hosts only (`SANDBOX_HOSTS`) or to an Interactive Brokers paper
account behind your own gateway. The live brokers are listed after this section. Checked against the official docs and terms on 2026-12-04; tested against the
documentation's examples.

| Broker | Host | Endpoints | Keys | Limits |
|---|---|---|---|---|
| `alpaca-paper` | `https://paper-api.alpaca.markets` | `POST/GET/DELETE /v2/orders`, `GET /v2/orders:by_client_order_id`, `GET /v2/positions`, `GET /v2/account`; quotes from `data.alpaca.markets` | paper account key (`APCA-API-KEY-ID` / `APCA-API-SECRET-KEY`); paper and live keys are different | 200 requests per minute per account; TickWire stays at 180 |
| `binance-testnet` | `https://testnet.binance.vision` | `POST /api/v3/order` (weight 1, `FULL` answer), `POST /api/v3/order/test` (dry runs), `GET`/`DELETE /api/v3/order` (4 / 1), `GET /api/v3/openOrders` (6, 80 without symbol), `DELETE /api/v3/openOrders` (1), `GET /api/v3/allOrders` (20), `GET /api/v3/account` (20), `GET /api/v3/ticker/bookTicker` (2 / 4) | key made on testnet.binance.vision (GitHub login; HMAC keys) | the exchange's limits, per IP; read `exchangeInfo` on the testnet |
| `oanda-practice` | `https://api-fxpractice.oanda.com` | `POST /v3/accounts/{id}/orders`, `GET /orders/{id or @clientId}`, `GET /pendingOrders`, `GET /orders?state=ALL`, `PUT /orders/{id}/cancel`, `GET /openPositions`, `GET /summary`, `GET /pricing`, `GET /instruments`, `GET /transactions` | practice token (`OANDA_PRACTICE_TOKEN`) | 120 requests per second per IP; TickWire stays at 20 |
| `ibkr-paper` | your Client Portal Gateway, `https://localhost:5000/v1/api` | `POST /iserver/account/{acct}/orders`, `POST /iserver/reply/{id}`, `GET /iserver/account/orders`, `GET /iserver/account/order/status/{id}`, `DELETE /iserver/account/{acct}/order/{id}`, `GET /iserver/account/trades`, `GET /portfolio/accounts`, `/portfolio/{acct}/positions/{page}`, `/portfolio/{acct}/summary` | none: the gateway is logged in with the **paper** username | 1 order or account listing call per 5 s; 10 requests per second overall |

- **Alpaca paper:** anyone can open a paper-only account with an email address; it starts with $100k of
  simulated money. Orders fill when they become marketable against the NBBO; size is not checked against
  liquidity, and about 10 % of orders fill partially at random. Crypto orders are market, limit or
  stop_limit, `gtc` or `ioc`. Stock orders by amount (`notional`) are market `day` orders. Alpaca's Terms and
  Conditions limit use to personal, non-commercial purposes; making the service available to others through
  your own application needs 30 days' written notice to Alpaca.
  [Paper trading](https://docs.alpaca.markets/docs/paper-trading) ·
  [Terms and Conditions](https://files.alpaca.markets/disclosures/library/TermsAndConditions.pdf)
- **Binance Spot Test Network:** funds are virtual and cannot be moved in or out; the network is reset about
  once a month without notice, orders included. Its prices and order books are its own, not the real market's.
  The [TestNet terms](https://www.binance.com/en/about-legal/terms-testnets) allow testing and engineering only:
  no commercial use, no live deployment, and no use as a basis for trading or advice to anyone.
  `newClientOrderId` is only unique among open orders: the guard looks an id up before sending it again.
  [Testnet](https://testnet.binance.vision/) · [Spot API](https://developers.binance.com/en/docs/products/spot/rest-api)
- **Interactive Brokers paper:** a paper account comes with a funded live IBKR Pro account (there is no
  paper-only sign-up); it has its own username, made in Client Portal. Log the gateway in with that username.
  Before every call that touches the account, TickWire checks that IBKR reports a paper account (`isPaper`) and
  refuses otherwise (`reason: 'live'`). Orders: market, limit, stop, stop limit; `day`, `gtc` or `ioc`; a size in
  shares or contracts (no amount). Futures orders are sent with `manualIndicator: false` (placed by a program,
  CME rule 536-B), and cancels with `extOperator` (option `operator`, default `tickwire`). IBKR sometimes asks to
  confirm an order (price far from the market, size); TickWire confirms by default, since the guard already
  approved it, or calls your `onReply(messages)`. A futures order is valued at price × contract multiplier
  (ES: × 50), so `maxOrderNotional` is in dollars of exposure. Tested against the documentation's examples, not
  yet against a live paper account.
- **OANDA practice:** an fxTrade Practice account comes with play money. OANDA has no account field that tells
  practice from live: the host does, so `oanda-practice` only ever talks to `api-fxpractice.oanda.com` and checks it
  before every call that touches the account. Sizes are in units of the base (EUR on `EUR/USD`, ounces on
  `XAU/USD`), signed by the side; whole units on currencies (TickWire checks the instrument's
  `tradeUnitsPrecision` and `maximumOrderUnits` before sending). Orders: market (`fok`, the default, or `ioc`),
  limit and stop (`gtc` by default, `day` or `ioc`); no stop limit and no amount (`notional`). A market order OANDA
  cannot fill (market closed) comes back `canceled`. The order is valued at size × price in the quote currency
  (USD on `EUR/USD`, JPY on `USD/JPY`). Shorting a pair is ordinary on OANDA: set `allowShort: true` in the limits
  to allow it. `cancelAll` and the kill switch cancel pending entry orders and leave the stop-losses and
  take-profits attached to open trades in place. OANDA keeps a client id unique among pending orders only, and
  the guard looks the id up before sending it again. Tested against made-up fixtures built from OANDA's reference,
  not yet against a practice account.
- **Duplicates:** order requests are sent once, never retried blindly. When the answer is lost (timeout, 5xx) or
  the venue says the client id is taken, TickWire looks the order up by its client id before trying again.

## Live orders

| Broker | Host | Keys |
|---|---|---|
| `alpaca-live` | `https://api.alpaca.markets` (same Trading API v2 endpoints as paper) | live trading key: `ALPACA_LIVE_API_KEY_ID`, `ALPACA_LIVE_API_SECRET_KEY` |
| `binance-live` | `https://api.binance.com` (same Spot API endpoints as the testnet) | key with spot trading enabled: `BINANCE_TRADE_API_KEY`, `BINANCE_TRADE_API_SECRET` |
| `ibkr-live` | your Client Portal Gateway, `https://localhost:5000/v1/api` | none: the gateway logged in with your live username |
| `oanda-live` | `https://api-fxtrade.oanda.com` (same v20 endpoints as practice) | token of your live account: `OANDA_LIVE_TOKEN` (never the practice variable); `OANDA_LIVE_ACCOUNT_ID` if it has several |
| `solana-live` | `https://api.jup.ag` for routes, your Solana RPC to send | hot wallet key: `SOLANA_HOT_WALLET_KEY` (a dedicated wallet with small funds) |

- `guard()` refuses these brokers unless the limits contain `live: true`, `dailyLossLimit` and `maxOrderSize`.
  Orders inside the limits are sent without confirmation unless you pass `confirm`.
- Each venue allows API trading on your own account: Alpaca's Trading API, Binance's Spot API (keys with
  "Enable Spot & Margin Trading"; restrict them to your IP and leave withdrawals off), IBKR's Web API for its
  clients, OANDA's v20 API under its API License Agreement (automated trading allowed once tested on practice). The
  same terms as above apply, in particular Alpaca's limits on making the service available to others and OANDA's
  internal-use-only licence.
- TickWire gives no advice and no warranty (ISC license). You are responsible for every order sent from your account.
