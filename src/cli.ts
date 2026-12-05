#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { InvalidArgumentError, TickwireError } from './core/errors.js';
import { instrument } from './core/instrument.js';
import { parseTimeframe, type Timeframe } from './core/timeframe.js';
import type { Candle } from './core/types.js';
import { createProvider } from './providers/create.js';
import { checkCandles } from './series/check.js';
import { loadCandles } from './series/load.js';
import { defaultCacheDir, FileStore } from './series/store.js';
import { periodFloor } from './series/time.js';
import { readFile } from 'node:fs/promises';
import { fillsFromCsv, fillsToCsv } from './history/csv.js';
import type { Fill } from './history/fill.js';
import { fillVenues, importFills } from './history/import/index.js';
import { checkProvider } from './connect/check.js';
import { compareCandles } from './connect/compare.js';
import { loadPlugin } from './connect/plugin.js';
import { registeredProviders } from './connect/registry.js';
import { PROVIDER_IDS } from './providers/create.js';
import { TRADE_COMMANDS, TRADE_HELP } from './trade/cli.js';
import { IBKR_HELP, ibkrCommand } from './ibkr/cli.js';
import { SOLANA_HELP, solanaCommand, solanaOptions } from './solana/cli.js';
import { OANDA_HELP, oandaCommand } from './oanda/cli.js';

const HELP = `tickwire: market data from the command line. Output is JSON on stdout; errors are JSON on stderr.

Usage:
  tickwire candles <provider> <instrument> <timeframe> [options]
  tickwire check   <provider> <instrument> <timeframe> [options]   gaps, duplicates and alignment
  tickwire quote   <provider> <instrument>
  tickwire cache   path | clear [<provider> <instrument> <timeframe>]
  tickwire trades import <venue|file.csv> [--symbols BTC/USDT,ETH/USDT] [--since 1y] [--format json|jsonl|csv]
  tickwire compare <instrument> <timeframe> <provider[:instrument]> <provider[:instrument]>... [--since 7d]
  tickwire check-provider <provider> <instrument> [<timeframe>] [--stream]   does a source keep the contract?
  tickwire providers                                                    built-in and plugin ids

Custom sources: --plugin ./my-source.mjs (repeatable) or TICKWIRE_PLUGINS=a.mjs,b.mjs loads files whose
default export is a provider definition ({ id, timeframes, getCandles }) or { providers, fillSources }.

Providers: binance, coinbase, kraken, alpaca (APCA_API_KEY_ID / APCA_API_SECRET_KEY), ibkr (your Client Portal Gateway),
jupiter (Solana token prices, quotes only), oanda (forex and metals: EUR/USD, XAU/USD; OANDA_PRACTICE_TOKEN).
Instruments: BTC/USDT, ETH/USD, AAPL, futures ES@2026-12, forex EUR/USD and gold XAU/USD (oanda). Timeframes: 1m 5m 15m 1h 4h 1d 1w 1M.

Options for candles and check:
  --since <duration|time>   start, e.g. 7d, 6mo, 1y, 2026-01-01 (default: the last --limit candles)
  --to <duration|time>      end (default: now)
  --limit <n>               keep only the last n candles (default 200 without --since)
  --forming                 append the candle still forming
  --format json|jsonl|csv   candles output (default json: a summary plus the candles)
  --no-cache                fetch everything, keep nothing
  --cache-dir <dir>         default: $TICKWIRE_CACHE or ~/.cache/tickwire

Trades import reads the trader's own read-only key from the environment: BINANCE_API_KEY/BINANCE_API_SECRET,
COINBASE_API_KEY/COINBASE_API_SECRET/COINBASE_API_PASSPHRASE, KRAKEN_API_KEY/KRAKEN_API_SECRET, APCA_* (--paper),
OANDA_LIVE_TOKEN (oanda) or OANDA_PRACTICE_TOKEN (oanda-practice).
Binance and Coinbase need --symbols. binance-convert reads Binance Convert conversions (same key; --symbols filters,
--since defaults to 2019-01-01). A .csv path reads a venue export instead. Default output: a summary plus the fills.

${TRADE_HELP}

${IBKR_HELP}

${SOLANA_HELP}

${OANDA_HELP}

Examples:
  tickwire candles binance BTC/USDT 1h --since 7d
  tickwire candles alpaca AAPL 1d --since 1y --format csv
  tickwire quote coinbase ETH/USD
  tickwire candles ibkr ES@2026-12 5m --since 2d
  tickwire candles oanda XAU/USD 1h --since 7d
  tickwire trades import kraken --since 1y --format csv > trades.csv
  tickwire trades import binance-convert --format csv > conversions.csv
  tickwire solana balances --address <wallet>
  tickwire compare BTC/USD 1h binance:BTC/USDT coinbase kraken --since 3d
  tickwire check-provider my-feed EUR/USD 1h --plugin ./my-feed.mjs`;

function out(value: unknown) {
  process.stdout.write(JSON.stringify(value) + '\n');
}

function args(positionals: string[], n: number, usage: string): string[] {
  if (positionals.length < n) throw new InvalidArgumentError(`usage: tickwire ${usage}`);
  return positionals;
}

async function store(values: Record<string, unknown>) {
  if (values['no-cache']) return undefined;
  return new FileStore(typeof values['cache-dir'] === 'string' ? values['cache-dir'] : await defaultCacheDir());
}

async function candles(pos: string[], values: Record<string, unknown>): Promise<Candle[]> {
  const [providerId, symbol, tf] = args(pos, 3, `${pos[0] ?? 'candles'} <provider> <instrument> <timeframe>`).slice(1) as [string, string, string];
  parseTimeframe(tf);
  const timeframe = tf as Timeframe;
  const provider = createProvider(providerId);
  const limit = values.limit === undefined ? (values.since === undefined ? 200 : undefined) : Number(values.limit);
  if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) throw new InvalidArgumentError('--limit must be a positive integer');
  let from: string | number | undefined = values.since as string | undefined;
  if (from === undefined) {
    let t = periodFloor(Date.now(), timeframe);
    for (let i = 0; i < limit!; i++) t = periodFloor(t - 1, timeframe);
    from = t;
  }
  const s = await store(values);
  const list = await loadCandles({
    provider,
    instrument: instrument(symbol),
    timeframe,
    from,
    ...(values.to !== undefined ? { to: values.to as string } : {}),
    ...(values.forming ? { forming: true } : {}),
    ...(s ? { store: s } : {}),
  });
  return limit === undefined ? list : list.slice(-limit);
}

type Values = Record<string, unknown>;
const iso = (t: number) => new Date(t).toISOString();

async function candlesCommand(pos: string[], values: Values) {
  const list = await candles(pos, values);
  const format = values.format ?? 'json';
  if (format === 'jsonl') {
    for (const c of list) out(c);
  } else if (format === 'csv') {
    process.stdout.write('time,open,high,low,close,volume,closed\n');
    for (const c of list) process.stdout.write(`${iso(c.time)},${c.open},${c.high},${c.low},${c.close},${c.volume},${c.closed}\n`);
  } else if (format === 'json') {
    const [, provider, symbol, timeframe] = pos;
    out({
      provider,
      instrument: instrument(symbol!).symbol,
      timeframe,
      count: list.length,
      first: list[0] ? iso(list[0].time) : null,
      last: list.length ? iso(list[list.length - 1]!.time) : null,
      gaps: checkCandles(list, timeframe as Timeframe).gaps.length,
      candles: list,
    });
  } else {
    throw new InvalidArgumentError('--format must be json, jsonl or csv');
  }
}

async function checkCommand(pos: string[], values: Values) {
  const r = checkCandles(await candles(pos, values), pos[3] as Timeframe);
  out({
    count: r.count,
    first: r.first !== undefined ? iso(r.first) : null,
    last: r.last !== undefined ? iso(r.last) : null,
    missingPeriods: r.gaps.reduce((a, g) => a + g.missing, 0),
    gaps: r.gaps.map((g) => ({ from: iso(g.from), to: iso(g.to), missing: g.missing })),
    duplicates: r.duplicates.map(iso),
    unordered: r.unordered,
    misaligned: r.misaligned.map(iso),
  });
}

async function quoteCommand(pos: string[]) {
  const [, providerId, symbol] = args(pos, 3, 'quote <provider> <instrument>');
  out(await createProvider(providerId!).getQuote(instrument(symbol!)));
}

async function cacheCommand(pos: string[], values: Values) {
  const dir = typeof values['cache-dir'] === 'string' ? values['cache-dir'] : await defaultCacheDir();
  if (pos[1] === 'path') return out({ path: dir });
  if (pos[1] !== 'clear') throw new InvalidArgumentError('usage: tickwire cache path | clear [<provider> <instrument> <timeframe>]');
  const fs = new FileStore(dir);
  const [, , providerId, symbol, tf] = pos;
  if (providerId && symbol && tf) {
    parseTimeframe(tf);
    await fs.clear({ provider: providerId, symbol: instrument(symbol).symbol, timeframe: tf as Timeframe });
  } else {
    await fs.clear();
  }
  out({ cleared: true });
}

async function readFills(source: string, values: Values): Promise<{ fills: Fill[]; skipped: { line: number; reason: string }[] }> {
  if (/\.(csv|tsv|txt)$/i.test(source)) return fillsFromCsv(await readFile(source, 'utf8'));
  const symbols = typeof values.symbols === 'string' ? values.symbols.split(',').filter(Boolean) : undefined;
  const fills = await importFills(source, {
    ...(symbols ? { instruments: symbols } : {}),
    ...(values.since !== undefined ? { from: values.since as string } : {}),
    ...(values.to !== undefined ? { to: values.to as string } : {}),
    ...(values.paper ? { paper: true } : {}),
    ...(source.toLowerCase() === 'solana' ? solanaOptions(values) : {}),
  });
  return { fills, skipped: [] };
}

async function tradesCommand(pos: string[], values: Values) {
  const [, sub, source] = args(pos, 3, 'trades import <venue|file.csv>');
  if (sub !== 'import') throw new InvalidArgumentError('usage: tickwire trades import <venue|file.csv>');
  const { fills, skipped } = await readFills(source!, values);
  const format = values.format ?? 'json';
  if (format === 'csv') return void process.stdout.write(fillsToCsv(fills));
  if (format === 'jsonl') return fills.forEach(out);
  if (format !== 'json') throw new InvalidArgumentError('--format must be json, jsonl or csv');
  const byInstrument: Record<string, number> = {};
  for (const f of fills) byInstrument[f.instrument.symbol] = (byInstrument[f.instrument.symbol] ?? 0) + 1;
  out({
    source,
    count: fills.length,
    first: fills[0] ? iso(fills[0].time) : null,
    last: fills.length ? iso(fills[fills.length - 1]!.time) : null,
    byInstrument,
    skipped,
    fills,
  });
}

async function compareCommand(pos: string[], values: Values) {
  const [, symbol, tf, ...sources] = args(pos, 5, 'compare <instrument> <timeframe> <provider[:instrument]> <provider[:instrument]>...');
  parseTimeframe(tf!);
  const list = sources.map((s) => {
    const [id, sym] = s.split(':') as [string, string | undefined];
    return { provider: createProvider(id), instrument: instrument(sym ?? symbol!) };
  });
  const r = await compareCandles(list, symbol!, tf as Timeframe, {
    from: (values.since as string | undefined) ?? '7d',
    ...(values.to !== undefined ? { to: values.to as string } : {}),
  });
  out({
    ...r,
    from: iso(r.from),
    to: iso(r.to),
    sources: r.sources.map((s) => ({ ...s, worst: s.worst.map((d) => ({ ...d, time: iso(d.time) })) })),
  });
}

async function checkProviderCommand(pos: string[], values: Values) {
  const [, providerId, symbol, tf] = args(pos, 3, 'check-provider <provider> <instrument> [<timeframe>]');
  if (tf) parseTimeframe(tf);
  const report = await checkProvider(createProvider(providerId!), symbol!, { ...(tf ? { timeframe: tf as Timeframe } : {}), ...(values.stream ? { stream: true } : {}) });
  out(report);
  if (!report.ok) process.exitCode = 1;
}

async function providersCommand() {
  out({ builtIn: [...PROVIDER_IDS], plugins: registeredProviders(), fillVenues: fillVenues() });
}

const COMMANDS: Record<string, (pos: string[], values: Values) => Promise<void>> = {
  candles: candlesCommand,
  check: checkCommand,
  quote: quoteCommand,
  cache: cacheCommand,
  trades: tradesCommand,
  compare: compareCommand,
  'check-provider': checkProviderCommand,
  providers: providersCommand,
  ibkr: (pos, values) => ibkrCommand(pos, values, out),
  solana: (pos, values) => solanaCommand(pos, values, out),
  oanda: (pos, values) => oandaCommand(pos, values, out),
  ...Object.fromEntries(Object.entries(TRADE_COMMANDS).map(([k, f]) => [k, (pos: string[], values: Values) => f(pos, values, out)])),
};

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      since: { type: 'string' },
      to: { type: 'string' },
      limit: { type: 'string' },
      forming: { type: 'boolean' },
      format: { type: 'string' },
      'no-cache': { type: 'boolean' },
      'cache-dir': { type: 'string' },
      symbols: { type: 'string' },
      paper: { type: 'boolean' },
      live: { type: 'boolean' },
      stream: { type: 'boolean' },
      plugin: { type: 'string', multiple: true },
      status: { type: 'string' },
      notional: { type: 'string' },
      price: { type: 'string' },
      stop: { type: 'string' },
      type: { type: 'string' },
      tif: { type: 'string' },
      'client-id': { type: 'string' },
      submit: { type: 'boolean' },
      all: { type: 'boolean' },
      guard: { type: 'string' },
      reason: { type: 'string' },
      address: { type: 'string' },
      tokens: { type: 'string' },
      slippage: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const command = positionals[0];
  if (!command || values.help || command === 'help') {
    process.stdout.write(HELP + '\n');
    return;
  }
  const run = COMMANDS[command];
  if (!run) throw new InvalidArgumentError(`Unknown command "${command}". Run tickwire --help.`);
  const plugins = [...(process.env['TICKWIRE_PLUGINS']?.split(',') ?? []), ...(values.plugin ?? [])].map((p) => p.trim()).filter(Boolean);
  for (const path of plugins) await loadPlugin(path);
  await run(positionals, values);
}

process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

main(process.argv.slice(2)).catch((error: unknown) => {
  const e = error instanceof Error ? error : new Error(String(error));
  process.stderr.write(
    JSON.stringify({ error: { name: e.name, message: e.message, ...(e instanceof TickwireError && e.provider ? { provider: e.provider } : {}) } }) + '\n',
  );
  process.exitCode = e instanceof InvalidArgumentError || e.name === 'TypeError' ? 2 : 1;
});
