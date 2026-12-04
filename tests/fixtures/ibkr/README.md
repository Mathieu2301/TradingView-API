# IBKR fixtures

Payload shapes follow the examples of the IBKR Web API documentation (https://www.interactivebrokers.com/docs/web-api/,
checked 2026-12-04): auth status, `/iserver/accounts`, `/trsrv/stocks`, `/trsrv/futures`, `/iserver/secdef/search`,
`/iserver/contract/{conid}/info`, snapshot (pre-flight and data), `/iserver/marketdata/history`, order reply and
placement, order status, live orders, positions, portfolio summary and trades. Account ids, conids, dates and prices
were changed to a paper account (`DU…`) and to ES contracts that are live on 2026-12-04. Not recorded from a live
account yet.
