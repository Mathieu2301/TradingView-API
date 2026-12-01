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

const HELP = `tickwire: market data from the command line. Output is JSON on stdout; errors are JSON on stderr.

Usage:
  tickwire candles <provider> <instrument> <timeframe> [options]
  tickwire check   <provider> <instrument> <timeframe> [options]   gaps, duplicates and alignment
  tickwire quote   <provider> <instrument>
  tickwire cache   path | clear [<provider> <instrument> <timeframe>]

Providers: binance, coinbase, kraken, alpaca (APCA_API_KEY_ID / APCA_API_SECRET_KEY).
Instruments: BTC/USDT, ETH/USD, AAPL. Timeframes: 1m 5m 15m 1h 4h 1d 1w 1M.

Options for candles and check:
  --since <duration|time>   start, e.g. 7d, 6mo, 1y, 2026-01-01 (default: the last --limit candles)
  --to <duration|time>      end (default: now)
  --limit <n>               keep only the last n candles (default 200 without --since)
  --forming                 append the candle still forming
  --format json|jsonl|csv   candles output (default json: a summary plus the candles)
  --no-cache                fetch everything, keep nothing
  --cache-dir <dir>         default: $TICKWIRE_CACHE or ~/.cache/tickwire

Examples:
  tickwire candles binance BTC/USDT 1h --since 7d
  tickwire candles alpaca AAPL 1d --since 1y --format csv
  tickwire quote coinbase ETH/USD`;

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
      help: { type: 'boolean', short: 'h' },
    },
  });
  const command = positionals[0];
  if (!command || values.help || command === 'help') {
    process.stdout.write(HELP + '\n');
    return;
  }
  switch (command) {
    case 'candles': {
      const list = await candles(positionals, values);
      const format = values.format ?? 'json';
      if (format === 'jsonl') for (const c of list) out(c);
      else if (format === 'csv') {
        process.stdout.write('time,open,high,low,close,volume,closed\n');
        for (const c of list) process.stdout.write(`${new Date(c.time).toISOString()},${c.open},${c.high},${c.low},${c.close},${c.volume},${c.closed}\n`);
      } else if (format === 'json') {
        const [, providerId, symbol, timeframe] = positionals;
        const report = checkCandles(list, timeframe as Timeframe);
        out({
          provider: providerId,
          instrument: instrument(symbol!).symbol,
          timeframe,
          count: list.length,
          first: list[0] ? new Date(list[0].time).toISOString() : null,
          last: list.length ? new Date(list[list.length - 1]!.time).toISOString() : null,
          gaps: report.gaps.length,
          candles: list,
        });
      } else throw new InvalidArgumentError('--format must be json, jsonl or csv');
      return;
    }
    case 'check': {
      const list = await candles(positionals, values);
      const r = checkCandles(list, positionals[3] as Timeframe);
      const iso = (t: number) => new Date(t).toISOString();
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
      return;
    }
    case 'quote': {
      const [, providerId, symbol] = args(positionals, 3, 'quote <provider> <instrument>');
      out(await createProvider(providerId!).getQuote(instrument(symbol!)));
      return;
    }
    case 'cache': {
      const dir = typeof values['cache-dir'] === 'string' ? values['cache-dir'] : await defaultCacheDir();
      if (positionals[1] === 'path') return out({ path: dir });
      if (positionals[1] === 'clear') {
        const fs = new FileStore(dir);
        const [, , providerId, symbol, tf] = positionals;
        if (providerId && symbol && tf) {
          parseTimeframe(tf);
          await fs.clear({ provider: providerId, symbol: instrument(symbol).symbol, timeframe: tf as Timeframe });
        } else await fs.clear();
        return out({ cleared: true });
      }
      throw new InvalidArgumentError('usage: tickwire cache path | clear [<provider> <instrument> <timeframe>]');
    }
    default:
      throw new InvalidArgumentError(`Unknown command "${command}". Run tickwire --help.`);
  }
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
