Order execution fixtures, copied from the example payloads of each venue's official API reference (checked
2026-12-04; no sandbox key was available). Values are the documentation's, not recorded account data:

- `alpaca-order.json`, `alpaca-crypto-order.json`: Alpaca Trading API, `POST /v2/orders` response examples (equity and crypto).
- `alpaca-positions.json`: Alpaca Trading API, `GET /v2/positions` example.
- `alpaca-account.json`: Alpaca Trading API, `GET /v2/account` example.
- `binance-order-full.json`: Binance Spot API, `POST /api/v3/order` `FULL` response example (the doc's comment removed).
  The doc example is not self-consistent (`cummulativeQuoteQty` does not match the fills): tests do not compare them.
- `binance-order-query.json`: `GET /api/v3/order` example, conditional fields that do not apply to a plain limit order removed.
- `binance-order-cancel.json`: `DELETE /api/v3/order` example, conditional fields removed.
- `binance-account.json`: `GET /api/v3/account` example.
- `binance-book-tickers.json`: `GET /api/v3/ticker/bookTicker` example for several symbols.
