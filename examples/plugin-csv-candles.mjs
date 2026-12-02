// A custom source as a plugin: candles from your own CSV files (a data vendor's export, a broker download...).
// It needs no dependency on tickwire: the default export is a plain provider definition.
//
//   CANDLES_DIR=./data tickwire candles csv-files EUR/USD 1h --since 30d --plugin examples/plugin-csv-candles.mjs
//   CANDLES_DIR=./data tickwire check-provider csv-files EUR/USD 1h --plugin examples/plugin-csv-candles.mjs
//
// Files: $CANDLES_DIR/<SYMBOL with / replaced by _>_<timeframe>.csv, e.g. EUR_USD_1h.csv, with a header row
// time,open,high,low,close,volume (time as ISO 8601 or ms since epoch, the open time of the period, UTC).
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const dir = process.env.CANDLES_DIR ?? '.';
const cache = new Map();

async function rows(symbol, timeframe) {
  const file = join(dir, `${symbol.replace('/', '_')}_${timeframe}.csv`);
  if (!cache.has(file)) {
    const text = await readFile(file, 'utf8');
    const [header, ...lines] = text.trim().split(/\r?\n/);
    const cols = header.split(',').map((c) => c.trim().toLowerCase());
    const at = (name) => cols.indexOf(name);
    cache.set(
      file,
      lines.map((line) => {
        const v = line.split(',');
        const t = v[at('time')];
        return {
          time: /^\d+$/.test(t) ? Number(t) : Date.parse(t),
          open: Number(v[at('open')]),
          high: Number(v[at('high')]),
          low: Number(v[at('low')]),
          close: Number(v[at('close')]),
          volume: Number(v[at('volume')] ?? 0),
        };
      }),
    );
  }
  return cache.get(file);
}

export default {
  id: 'csv-files',
  timeframes: ['1m', '5m', '15m', '1h', '4h', '1d'],
  // Return everything: tickwire sorts, trims to the query and sets `closed`.
  getCandles: (instrument, timeframe) => rows(instrument.symbol, timeframe),
};
