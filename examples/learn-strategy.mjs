// Study a trader's history: rebuild round trips, put each entry in its market context, look for patterns on the
// older 70 % of trips, then check them on the newer 30 %.
// Run: node examples/learn-strategy.mjs trades.csv      (an export from Binance, Coinbase, Kraken, or any CSV)
//      node examples/learn-strategy.mjs kraken          (KRAKEN_API_KEY / KRAKEN_API_SECRET, read-only)
import { readFile } from 'node:fs/promises';
import {
  bucket,
  chronologicalSplit,
  defaultCacheDir,
  FileStore,
  fillsFromCsv,
  groupBy,
  importFills,
  loadTripContext,
  roundTrips,
  summarize,
} from 'tickwire';

const source = process.argv[2] ?? 'trades.csv';
const fills = source.endsWith('.csv') ? fillsFromCsv(await readFile(source, 'utf8')).fills : await importFills(source, { from: '2y' });

const { trips, open, unmatched } = roundTrips(fills);
console.log({ fills: fills.length, trips: trips.length, open: open.length, unmatched: unmatched.length });

// Candles are cached: the next run is instant. Set timeZone to the trader's own zone.
const withContext = await loadTripContext(trips, { timeframe: '1h', store: new FileStore(await defaultCacheDir()), timeZone: 'UTC' });
const { train, test } = chronologicalSplit(withContext, 0.3);

const pct = (x) => `${(x * 100).toFixed(2)} %`;
const show = (title, groups) => {
  console.log(`\n${title}`);
  for (const g of groups) console.log(`  ${g.group.padEnd(10)} n=${String(g.count).padStart(4)}  win ${pct(g.winRate)}  expectancy ${pct(g.expectancy)}  PF ${g.profitFactor.toFixed(2)}`);
};

console.log('\nAll trips (train):', summarize(train));
show('By hour of entry', groupBy(train, 'context.entry.hour', { minCount: 10 }));
show('By trend at entry', groupBy(train, 'context.entry.trend', { minCount: 10 }));
show('By RSI 14 at entry', groupBy(train, (t) => bucket(t.context.entry.rsi14, [30, 50, 70]), { minCount: 10 }));
show('By side', groupBy(train, 'side'));

// A hypothesis found on train, e.g. "longs in an uptrend do better", checked on trips the analysis never saw.
const rule = (t) => t.side === 'long' && t.context.entry.trend === 'up';
show('Hypothesis on held-out trips', groupBy(test, (t) => (rule(t) ? 'matches' : 'other')));
