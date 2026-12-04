# Positioning

What TickWire is for, who uses it, and what it is not. This rests on a review of existing tools done on 2026-12-01 against GitHub, npm, PyPI and the official docs. Issue numbers point to each project's own GitHub repository.

## In one sentence

TickWire is the market toolkit for **AI agents that have a computer**: the agent writes and runs TypeScript with it to fetch prices, watch markets around the clock, study a trader's history and apply that trader's strategy.

## Who it is for

**The main user is an agent, not a developer.** That agent runs all the time on its own machine and works for one trader. It writes short scripts (Node or Bun, TypeScript runs as is) and keeps them running. The trader gives it a direction rather than a specification, often as a chart screenshot, a voice note or a one-line message.

**The case we build for first: AI-assisted manual trading.** A discretionary trader has a strategy and spends hours watching screens for setups. Their agent takes over the watching and keeps them to their own rules:

1. **Onboarding.** The agent asks about the trader's experience and preferences.
2. **Learning the strategy.** It imports the trader's history, often hundreds or thousands of trades. It puts every entry and exit back in its market context and suggests the patterns it sees as questions ("you mostly enter on a breakout after 10:00, is that deliberate?"). The trader confirms or corrects, and the strategy is learned through conversation.
3. **Smart alerts.** The agent turns the strategy into watchers that run 24/7 and wake it only when a setup forms.
4. **Discipline.** Before an order, the agent checks it against the strategy and asks when the trade looks driven by emotion rather than by the plan.
5. **Hands-off execution.** Only when the trader asks for it, the agent applies the learned rules while they sleep, within the risk limits they set.

That product is an agent experience, not part of this library. TickWire is what makes the agent's job easy. Fully automated strategy research (algorithmic trading) also benefits from the same primitives, but it is not what drives the design.

## Why existing tools do not cover it

- **Exchange connectors give you API calls, not series you can trust.** [CCXT](https://github.com/ccxt/ccxt) covers 100+ exchanges, but known bugs show what it leaves to you:
  - Candles go wrong per exchange: the last candle is missing or stale (ccxt#24007), and pagination fails for one market type only (ccxt#23194).
  - Data comes back duplicated (ccxt#4277).
  - Joining the history to the live stream is up to you (ccxt#25699).
  - Its Alpaca support is crypto only.
- **Indicator libraries are catalogues, not watchers.**
  - technicalindicators has not had a release since 2020, and its users report wrong values (#249, #220).
  - trading-signals is good and streaming-first. It has no crypto exchanges, though, and nothing to watch markets or to study a trader's own trades.
- **Backtesters test strategies written as code by quants.**
  - backtrader is unmaintained.
  - vectorbt is moving to a paid version.
  - freqtrade, NautilusTrader and Lean are heavy.
  - None of them starts from a person's trade history.
- **Agent tools for markets are thin API wrappers, mostly MCP servers.** They return unbounded arrays of raw data. An agent with a computer does better writing code against a good library, and keeping it running.

## What TickWire provides

1. **Series you can trust.**
   - Backfill switches to the live stream without a gap or an overlap.
   - Each candle says explicitly whether it is still forming or closed.
   - Gaps and duplicates are found, repaired, and the rest is reported.
   - A local cache resumes where it stopped, so the agent never downloads the same months twice.
2. **Watchers.** Conditions written in plain TypeScript (for example "RSI 14 under 30 on ETH 1h and a break of yesterday's low") run as long-lived background processes. They use almost no resources and emit an event when they trigger. That is how an agent watches dozens of setups around the clock and only wakes up when something happens.
3. **Trade history analysis.**
   - Imports fills from brokers and exchanges, or from CSV exports.
   - Rebuilds round trips.
   - Records the market context at every entry and exit: trend, volatility, distance to recent highs and lows, time of day, indicator values.
   - Gives the agent comparable features to form hypotheses about the trader's strategy, and to check them on enough trades to mean something.
4. **Replay and backtest of a learned strategy.** Strategies only see closed candles, and orders fill at the next open, so look-ahead is impossible. The same data and rules always give the same result.
5. **Accounts and guarded execution.**
   - Reads positions, orders and balances through each broker's official API.
   - Places orders only through a guard: per-trade and per-day loss limits, a maximum size and a kill switch, all set by the trader.
6. **Show, don't dump.** Compact summaries and charts rendered as SVG with no dependencies, so the agent can answer a screenshot with a chart.
7. **Forgiving inputs.** Instrument search ("eth" finds the right symbol on each provider), lenient timeframes and natural time ranges, because the trader speaks loosely and the agent translates.

### Interface choice

- **Code first.** The library is the product. It ships with a guide written for agents, inside the package, with short runnable recipes.
- **A small command-line tool, only where code is clumsy.** It covers one-shot lookups, cache management and starting or stopping watchers. Everything else is a few lines of TypeScript run by Node or Bun.
- **No MCP server.** Agents with a computer write code and outgrow fixed tool lists quickly.

## Ambition

TickWire aims to replace the stack an agent would otherwise patch together: CCXT for access, TA-Lib or a JS indicator package for maths, a backtester, and its own glue for caching, watching and journaling. It aims to be better on every step an agent assisting a trader actually takes. Coverage grows with official, documented broker and exchange APIs, starting with crypto and US equities. Futures and forex brokers come next, because many day traders trade there.

## What TickWire is not

- **Not a source of trading advice.** The agent applies the strategy its user taught it, within the limits its user set. TickWire ships no strategy and no signals.
- **Not a data redistributor.** Each user fetches their own data with their own access, under each provider's terms ([providers.md](providers.md)).
- **Not a CCXT clone.** It does not chase venue count for its own sake.

## Scope of v0.7 and next steps

| Item | Status | Next |
|---|---|---|
| Providers: Binance, Coinbase, Kraken, Alpaca (market data) | done | |
| Indicators (SMA, EMA, RSI, MACD, Bollinger, ATR, VWAP) | done | checked against published reference values; more only when the feature extraction needs them |
| Backtest (next-open fills, fees, slippage, metrics) | done | strategies replayed from a learned rule set |
| Series: backfill + live + gap repair + local cache | done (`loadCandles`, `liveCandles`, `checkCandles`, `FileStore`) | |
| Watchers (long-running conditions, events) | done (`watch`, `appendJsonl`, `postJson`) | |
| Trade history: fills from Binance, Coinbase, Kraken, Alpaca and CSV exports; round trips; market context at entry and exit; grouped stats and a chronological split | done in 0.2 (`importFills`, `fillsFromCsv`, `roundTrips`, `loadTripContext`, `groupBy`, `chronologicalSplit`) | importers checked against live accounts; more venues as traders bring them |
| Own sources: plug in any data source or broker history, combine sources with routing and fallback, compare them, check a source against the contract | done in 0.3 (`defineProvider`, `registerProvider`, `--plugin`, `registerFillSource`, `combineProviders`, `compareCandles`, `checkProvider`); forex and future instruments (`ES@2026-12`) | OANDA and cTrader |
| Interactive Brokers: stocks and futures market data, contract lookup, guarded paper orders, through the user's own Client Portal Gateway | done in 0.5 (`IbkrProvider`, `IbkrPaperBroker`, `IbkrGateway`, `tickwire ibkr`) | checked against a live paper account |
| Accounts and guarded orders on sandboxes: Alpaca paper, Binance Spot testnet; limits per order, position and day, allowed instruments, confirmation hook, dry run, idempotent client ids, kill switch, journal | done in 0.4 (`guard`, `AlpacaPaperBroker`, `BinanceTestnetBroker`, `tickwire order`) | checked on live sandbox accounts |
| Real-money orders: `alpaca-live`, `binance-live`, `ibkr-live`, opt-in by the trader (`live: true`), loss and size limits required | done in 0.6 (`AlpacaLiveBroker`, `BinanceLiveBroker`, `IbkrLiveBroker`) | checked on a funded account |
| On-chain: Solana wallet balances and swap history (public data), Jupiter prices, guarded swaps by mint (unsigned for the trader's wallet, or signed by a dedicated hot wallet) | done in 0.7 (`solanaBalances`, `importFills('solana')`, `JupiterProvider`, `SolanaBroker`, `SolanaLiveBroker`, `tickwire solana`) | EVM chains |
| Agent guide in the package | done ([agents.md](agents.md)) | |
| SVG charts, instrument search | | second |
| Small CLI (candles, check, quote, cache, trades import, compare, check-provider, `--plugin`, account, positions, orders, order place/cancel, kill, resume) | done | |

## Risks

- **trading-signals is the closest neighbour.** It is streaming indicators plus a backtester, and a backtest MCP server is proposed in typedtrader#1275. It does not address the manual trader or crypto exchanges, which is where we start.
- **Inferring a strategy from history is easy to overfit.** It needs hundreds of trades, hypotheses presented as questions, and checks on trades held out from the analysis.
- **Exchange terms.** Several providers limit data to personal use or ask for consent before third-party applications are built (Kraken's terms, section 9, binds its users). The model fits: the agent belongs to the trader, runs on the trader's behalf, and redistributes nothing.
