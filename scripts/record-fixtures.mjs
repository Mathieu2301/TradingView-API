// Records real public responses into tests/fixtures/ so the test suite never touches the network.
// Usage: node scripts/record-fixtures.mjs   (Node 22+, run by hand, never in CI)
import { mkdir, writeFile } from 'node:fs/promises';

const OUT = new URL('../tests/fixtures/', import.meta.url);
const HOUR = 3_600_000;
// Fixed window: 2026-11-20 00:00 UTC, 48 hourly candles.
const FROM = Date.UTC(2026, 10, 20);
const TO = FROM + 47 * HOUR;

async function save(name, data) {
  const url = new URL(name, OUT);
  await mkdir(new URL('.', url), { recursive: true });
  await writeFile(url, JSON.stringify(data, null, 1) + '\n');
  console.log('saved', name);
}

async function get(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

async function record(url, seconds, subscribe, max = 40) {
  const messages = [];
  await new Promise((resolve) => {
    const ws = new WebSocket(url);
    const stop = () => {
      try {
        ws.close();
      } catch {
        // already closed
      }
      resolve();
    };
    const timer = setTimeout(stop, seconds * 1000);
    ws.onopen = () => { if (subscribe) ws.send(JSON.stringify(subscribe)); };
    ws.onmessage = (e) => {
      messages.push(JSON.parse(e.data));
      if (messages.length >= max) { clearTimeout(timer); stop(); }
    };
    ws.onerror = () => {};
  });
  return messages;
}

// Binance
await save('binance/klines-1h.json', await get(`https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1h&startTime=${FROM}&endTime=${TO}&limit=1000`));
await save('binance/ticker-24hr.json', await get('https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT'));
await save('binance/error-invalid-symbol.json', await (await fetch('https://api.binance.com/api/v3/klines?symbol=NOPEUSDT&interval=1h')).json());
await save('binance/ws-trade.json', await record('wss://stream.binance.com:9443/ws/btcusdt@trade', 8, null, 20));
await save('binance/ws-kline-1m.json', await record('wss://stream.binance.com:9443/ws/btcusdt@kline_1m', 8, null, 6));

// Coinbase Exchange
await save('coinbase/candles-1h.json', await get(`https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=3600&start=${new Date(FROM).toISOString()}&end=${new Date(TO).toISOString()}`));
await save('coinbase/book-level1.json', await get('https://api.exchange.coinbase.com/products/BTC-USD/book?level=1'));
await save('coinbase/ticker.json', await get('https://api.exchange.coinbase.com/products/BTC-USD/ticker'));
await save('coinbase/error-not-found.json', await (await fetch('https://api.exchange.coinbase.com/products/NOPE-USD/candles?granularity=3600')).json());
await save('coinbase/ws-matches.json', await record('wss://ws-feed.exchange.coinbase.com', 10, { type: 'subscribe', product_ids: ['BTC-USD'], channels: ['matches', 'heartbeat'] }, 30));

// Kraken
await save('kraken/ohlc-1h.json', await get('https://api.kraken.com/0/public/OHLC?pair=BTC/USD&interval=60'));
await save('kraken/ticker.json', await get('https://api.kraken.com/0/public/Ticker?pair=BTC/USD'));
await save('kraken/error-unknown-pair.json', await get('https://api.kraken.com/0/public/OHLC?pair=NOPE/USD&interval=60'));
await save('kraken/ws-trade.json', await record('wss://ws.kraken.com/v2', 10, { method: 'subscribe', params: { channel: 'trade', symbol: ['BTC/USD'], snapshot: false } }, 25));
await save('kraken/ws-ohlc-1m.json', await record('wss://ws.kraken.com/v2', 8, { method: 'subscribe', params: { channel: 'ohlc', symbol: ['BTC/USD'], interval: 1, snapshot: false } }, 15));
await save('kraken/ws-subscribe-error.json', await record('wss://ws.kraken.com/v2', 4, { method: 'subscribe', params: { channel: 'trade', symbol: ['NOPE/USD'] } }, 3));
