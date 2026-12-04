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
- The same terms as for market data apply: the data is for the trader's own use.


## Paper and testnet orders

TickWire places orders on two sandboxes only, and refuses any other host (`SANDBOX_HOSTS`). There is no live
trading in this version. Checked against the official docs and terms on 2026-12-04; tested against the
documentation's examples.

| Broker | Host | Endpoints | Keys | Limits |
|---|---|---|---|---|
| `alpaca-paper` | `https://paper-api.alpaca.markets` | `POST/GET/DELETE /v2/orders`, `GET /v2/orders:by_client_order_id`, `GET /v2/positions`, `GET /v2/account`; quotes from `data.alpaca.markets` | paper account key (`APCA-API-KEY-ID` / `APCA-API-SECRET-KEY`); paper and live keys are different | 200 requests per minute per account; TickWire stays at 180 |
| `binance-testnet` | `https://testnet.binance.vision` | `POST /api/v3/order` (weight 1, `FULL` answer), `POST /api/v3/order/test` (dry runs), `GET`/`DELETE /api/v3/order` (4 / 1), `GET /api/v3/openOrders` (6, 80 without symbol), `DELETE /api/v3/openOrders` (1), `GET /api/v3/allOrders` (20), `GET /api/v3/account` (20), `GET /api/v3/ticker/bookTicker` (2 / 4) | key made on testnet.binance.vision (GitHub login; HMAC keys) | the exchange's limits, per IP; read `exchangeInfo` on the testnet |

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
- **Duplicates:** order requests are sent once, never retried blindly. When the answer is lost (timeout, 5xx) or
  the venue says the client id is taken, TickWire looks the order up by its client id before trying again.
