# Positioning

What tickwire is for, what it is not, and what v0.1 keeps. Based on a review of existing tools on 2026-12-01 (GitHub, npm, PyPI and official docs). Issue numbers refer to each project's own GitHub repository.

## The short version

tickwire should not try to be another exchange connector. [CCXT](https://github.com/ccxt/ccxt) already covers 100+ exchanges with a funded team, near-daily releases and now an official MCP server. A four-venue copy of it would only be worse.

tickwire does three things that existing tools leave to the user:

1. **Candle series you can trust.** Today you get API calls and have to assemble the series yourself.
2. **Market data and backtests an agent can use safely and reproducibly.**
3. **Crypto and US equities behind one small typed API, with zero dependencies.**

## The gaps

### 1. Candle series you can trust

Every tool returns candles one request at a time and leaves the rest to you:
- joining history to the live stream;
- telling a forming candle from a closed one;
- finding gaps and duplicates;
- not downloading the same months twice.

These are the bugs people keep reporting:

- CCXT: last candle missing or stale (ccxt#24007), pagination failing for one market type only (ccxt#23194), duplicated rows on continuous fetch (ccxt#4277), and a gap between history and the live stream left to the user (ccxt#25699).
- Backtest engines hit the same problem from the other side: invalid bar timestamps in NautilusTrader (#2664), and freqtrade ships dedicated look-ahead checks because the issue keeps coming back.
- None of the MCP servers we looked at (ccxt-mcp, alpaca-mcp-server, community Binance ones) caches candles.

**What tickwire does:**

- A `Series` that backfills, then switches to live without a gap or overlap.
- Every candle carries an explicit `closed` flag; tickwire already has it.
- It detects and repairs gaps and duplicates, and reports what it could not repair.
- It keeps an incremental local cache: append-only files that resume where they stopped.
- It can export to plain files (JSONL/CSV) that DuckDB or Polars can query; tickwire does not embed either.

### 2. Built for agents: bounded, reproducible, no look-ahead

Agent tools for market data today are thin wrappers around the exchange API. They return raw, unbounded candle arrays, which are expensive in tokens. Nothing is cached or computed, and the same question can give a different answer an hour later. The proposal closest to ours is a backtest MCP server in trading-signals (typedtrader#1275); it is still open, not shipped. That issue makes the point well: computing an RSI is something an agent can already do, but evaluating a strategy over history is not.

**What tickwire does:** a JSON command-line tool and an MCP server built on the same core.

- `candles` returns a **dataset handle** rather than thousands of rows. The handle carries:
  - instrument, provider, timeframe;
  - range and row count;
  - the gaps found;
  - a content hash.
- Rows come back only on request, and in pages.
- `indicator` and `backtest` run on a cached dataset and return a short summary that cites the dataset hash. The same question on the same dataset always gives the same answer.
- Look-ahead is impossible by construction: strategies only see closed candles, and orders fill at the next open (already true in v0.1).

Examples of requests this should answer in one call:
- "hourly BTC candles for the last week";
- "backtest RSI 14 on ETH over 6 months".

### 3. Crypto and US equities in one typed API

- CCXT's Alpaca support is crypto only.
- trading-signals' adapters cover Alpaca, Trading 212 and IBKR, but no crypto exchange.
- tickwire puts Binance and Alpaca side by side under the same types.

This is a real but narrow niche: it is worth something only together with gaps 1 and 2.

## What tickwire is not

- **Not a CCXT replacement.** Few venues, chosen for their documented public APIs and terms.
- **Not an indicator catalogue.** trading-signals already does streaming indicators well (zero dependencies, replace mode for forming candles). The well-known technicalindicators package has had no release since 2020, and its users report wrong values (#249, #220). tickwire's indicators are building blocks for gap 2, checked against published reference values, not a list to grow.
- **Not a full backtesting platform.** Use vectorbt, NautilusTrader, Lean or freqtrade for that. tickwire's backtester stays small, deterministic and honest about its fills.
- **Not a trading bot.** No order placement.

## Scope changes proposed for v0.1

| Item | Current v0.1 branch | Proposal | Why |
|---|---|---|---|
| Binance | yes | **keep** | Reference crypto adapter; documented public market data |
| Alpaca | yes | **keep** | US equities: the gap 3 half that CCXT lacks |
| Kraken | yes | **remove** | Pure CCXT overlap; Kraken's terms require written consent for third-party apps |
| Coinbase | yes | **remove from v0.1** | Pure CCXT overlap; market-data terms limited to personal and research use |
| 7 indicators | yes | **keep, do not add** | Needed by the backtest and agent tools; stop presenting them as a feature |
| Backtest | yes | **keep, trim metrics** | Keep only what a compact, reproducible summary needs |
| Rate limiting, typed errors, reconnecting streams | yes | **keep, do not market** | Necessary plumbing, not a reason to choose tickwire |
| `Series` (backfill + live + gaps + cache) | no | **add** | Gap 1 |
| JSON CLI + MCP server | no | **add** | Gap 2. Keep zero runtime dependencies: the MCP server speaks JSON-RPC over stdio directly |

## Risks

- **trading-signals is the closest competitor, not CCXT.** If its MCP server (typedtrader#1275) ships first, our advantage narrows to the cache and to crypto support.
- **Demand for a minimal TypeScript backtester is unproven.** The agent use case is the bet.
- **Exchange terms.** Several exchanges limit use to personal or internal purposes. tickwire never redistributes data; each user fetches their own, under each provider's terms ([providers.md](providers.md)).
