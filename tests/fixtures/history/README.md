Trade history fixtures, built from the example payloads of each venue's official API reference
(no live key was available). Values are the documentation's, not recorded account data:

- `binance-mytrades.json`: Binance Spot API, `GET /api/v3/myTrades` response example.
- `binance-convert-tradeflow.json`: Binance Convert API, `GET /sapi/v1/convert/tradeFlow` response example.
- `coinbase-fills.json`: Coinbase Exchange API, `GET /fills` response example (YAML in the docs, same keys and values).
- `kraken-trades-history.json`: Kraken Spot REST, `POST /0/private/TradesHistory` response example.
- `alpaca-fills.json`: Alpaca Trading API, account activity `FILL` examples (API reference and account activities guide).
- `kraken-trades.csv`: the columns of Kraken's trades export, as listed in Kraken's support article on trade history fields; rows are illustrative.

The signature tests use the worked examples of the Binance (SIGNED endpoints) and Kraken (REST authentication) docs.
