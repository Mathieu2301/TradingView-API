import { InvalidArgumentError } from '../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { AssetClass, Instrument } from '../core/types.js';
import { parseVenueSymbol, sortFills, type Fill } from './fill.js';

/** Fields of a fill, and the CSV column that holds each one. */
export interface CsvMapping {
  time: string;
  side: string;
  price: string;
  size: string;
  symbol?: string;
  fee?: string;
  feeAsset?: string;
  id?: string;
  orderId?: string;
}

export interface CsvImportOptions {
  /** Venue name stored on each fill. Default: the detected format (`binance`, `coinbase`, `kraken`), else `csv`. */
  provider?: string;
  /** Column names to use, overriding what auto-detection found (case and spaces are ignored). */
  mapping?: Partial<CsvMapping>;
  /** Instrument of every row, when the file has no symbol column (a per-symbol export). */
  instrument?: InstrumentLike;
  /** Asset class of symbols without a separator (`AAPL` vs `BTCUSDT`). Default: guessed per symbol. */
  assetClass?: AssetClass;
  /** Offset of times written without a zone, in minutes east of UTC (default 0: UTC). */
  utcOffsetMinutes?: number;
  /** Column separator (default: detected among `,`, `;` and tab). */
  delimiter?: string;
}

export interface CsvImport {
  fills: Fill[];
  /** Detected format: `kraken`, `coinbase`, `binance`, `tickwire`, or `generic`. */
  format: string;
  /** The column used for each field. */
  mapping: CsvMapping;
  /** Rows that could not be read (1-based line numbers, header = line 1). */
  skipped: { line: number; reason: string }[];
}

/** RFC 4180 CSV: quoted fields, doubled quotes, CRLF or LF. Returns rows of raw strings. */
export function parseCsv(text: string, delimiter = ','): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let i = 0;
  while (i < src.length) {
    const [field, next] = readField(src, i, delimiter);
    row.push(field);
    i = next;
    const sep = src[i];
    if (sep === delimiter) {
      i++;
      if (i === src.length) row.push('');
      continue;
    }
    rows.push(row);
    row = [];
    i += sep === '\r' && src[i + 1] === '\n' ? 2 : 1;
  }
  if (row.length) rows.push(row);
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

/** One field starting at `start`; returns it and the index of the separator (or line end) after it. */
function readField(src: string, start: number, delimiter: string): [string, number] {
  if (src[start] !== '"') {
    let end = start;
    while (end < src.length && src[end] !== delimiter && src[end] !== '\n' && src[end] !== '\r') end++;
    return [src.slice(start, end), end];
  }
  let field = '';
  let i = start + 1;
  while (i < src.length) {
    const close = src.indexOf('"', i);
    if (close < 0) return [field + src.slice(i), src.length];
    field += src.slice(i, close);
    if (src[close + 1] !== '"') {
      // Closing quote: keep anything up to the separator (lenient with `"a"b`).
      let end = close + 1;
      while (end < src.length && src[end] !== delimiter && src[end] !== '\n' && src[end] !== '\r') end++;
      return [field + src.slice(close + 1, end), end];
    }
    field += '"';
    i = close + 2;
  }
  return [field, src.length];
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Accepted header names per field, most specific first (normalized: lower case, letters and digits only). */
const ALIASES: Record<keyof CsvMapping, string[]> = {
  time: ['dateutc', 'createdat', 'time', 'timestamp', 'datetime', 'date', 'executedat', 'filledat', 'transactiontime', 'tradetime'],
  side: ['side', 'type', 'action', 'direction', 'buysell'],
  price: ['price', 'fillprice', 'executionprice', 'avgprice', 'averageprice'],
  size: ['size', 'executed', 'vol', 'qty', 'quantity', 'filled', 'amount', 'volume', 'shares'],
  symbol: ['symbol', 'pair', 'market', 'product', 'productid', 'instrument', 'ticker', 'asset'],
  fee: ['fee', 'fees', 'commission', 'feeamount'],
  feeAsset: ['feeasset', 'feecoin', 'feecurrency', 'commissionasset', 'pricefeetotalunit', 'feeunit'],
  id: ['txid', 'tradeid', 'id', 'executionid', 'fillid', 'tradeno'],
  orderId: ['ordertxid', 'orderid', 'orderno', 'order'],
};

/** Headers that identify each known export (normalized). */
const FORMATS: [string, string[][]][] = [
  ['kraken', [['txid', 'ordertxid', 'pair', 'vol']]],
  ['coinbase', [['tradeid', 'product', 'createdat', 'sizeunit']]],
  ['binance', [['dateutc', 'pair'], ['dateutc', 'market']]],
  ['tickwire', [['provider', 'symbol', 'feeasset']]],
];

function detectFormat(headers: string[]): string {
  const h = new Set(headers.map(norm));
  const found = FORMATS.find(([, sets]) => sets.some((set) => set.every((x) => h.has(x))));
  return found ? found[0] : 'generic';
}

function detectMapping(headers: string[], format: string, override: Partial<CsvMapping>): CsvMapping {
  const byNorm = new Map(headers.map((h) => [norm(h), h] as const));
  const used = new Set<string>();
  const pick = (field: keyof CsvMapping): string | undefined => {
    const forced = override[field];
    if (forced !== undefined) {
      const h = byNorm.get(norm(forced));
      if (!h) throw new InvalidArgumentError(`CSV: no column "${forced}" for ${field} (columns: ${headers.join(', ')})`);
      return h;
    }
    // A Binance export has "Amount" (base) and "Executed": prefer "Executed" as the size.
    const aliases = format === 'binance' && field === 'size' ? ['executed', 'amount'] : ALIASES[field];
    for (const a of aliases) {
      const h = byNorm.get(a);
      if (h && !used.has(h)) return h;
    }
    return undefined;
  };
  const m: Partial<CsvMapping> = {};
  for (const field of Object.keys(ALIASES) as (keyof CsvMapping)[]) {
    const h = pick(field);
    if (h) {
      m[field] = h;
      used.add(h);
    }
  }
  const missing = (['time', 'side', 'price', 'size'] as const).filter((f) => !m[f]);
  if (missing.length) {
    throw new InvalidArgumentError(`CSV: cannot find the ${missing.join(', ')} column(s) among: ${headers.join(', ')}. Pass options.mapping.`);
  }
  return m as CsvMapping;
}

/** `0.5`, `1,234.5`, `0.00100000BTC` → value and optional asset suffix. */
export function parseAmount(raw: string): { value: number; asset?: string } {
  const m = /^\s*([-+]?[\d,]*\.?\d+(?:e[-+]?\d+)?)\s*([A-Za-z][A-Za-z0-9]{0,11})?\s*$/i.exec(raw);
  if (!m) return { value: NaN };
  const value = Number(m[1]!.replace(/,/g, ''));
  return m[2] ? { value, asset: m[2].toUpperCase() } : { value };
}

function parseTime(raw: string, offsetMinutes: number): number {
  const s = raw.trim();
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n < 1e11 ? Math.round(n * 1000) : n < 1e14 ? n : Math.round(n / 1000);
  }
  const iso = s.replace(' ', 'T');
  if (/(Z|[+-]\d\d:?\d\d)$/i.test(iso)) return Date.parse(iso);
  const t = Date.parse(`${iso}Z`);
  return Number.isFinite(t) ? t - offsetMinutes * 60_000 : Date.parse(s);
}

function parseSide(raw: string): 'buy' | 'sell' | undefined {
  const s = raw.trim().toLowerCase();
  if (s === 'buy' || s === 'b' || s === 'bought' || s === 'long') return 'buy';
  if (s === 'sell' || s === 's' || s === 'sold' || s === 'sell_short' || s === 'short') return 'sell';
  return undefined;
}

interface RowContext {
  format: string;
  provider: string;
  mapping: CsvMapping;
  index: Map<string, number>;
  options: CsvImportOptions;
  fixed?: Instrument;
}

function rowInstrument(get: Getter, ctx: RowContext): Instrument {
  if (ctx.fixed) return ctx.fixed;
  const symbol = get('symbol');
  if (!symbol) throw new InvalidArgumentError('no symbol: pass options.instrument');
  return parseVenueSymbol(symbol, { kraken: ctx.format === 'kraken', ...(ctx.options.assetClass ? { assetClass: ctx.options.assetClass } : {}) });
}

type Getter = (f: keyof CsvMapping) => string | undefined;

function getter(row: string[], ctx: RowContext): Getter {
  return (f) => {
    const col = ctx.mapping[f];
    return col === undefined ? undefined : row[ctx.index.get(col)!]?.trim();
  };
}

/** The four required fields, validated. */
function core(get: Getter, ctx: RowContext): Pick<Fill, 'side' | 'time' | 'price' | 'size'> {
  const side = parseSide(get('side') ?? '');
  const time = parseTime(get('time') ?? '', ctx.options.utcOffsetMinutes ?? 0);
  const price = parseAmount(get('price') ?? '').value;
  const size = Math.abs(parseAmount(get('size') ?? '').value);
  if (!side) throw new InvalidArgumentError(`unknown side "${get('side')}"`);
  if (!Number.isFinite(time)) throw new InvalidArgumentError(`unreadable time "${get('time')}"`);
  if (!(price > 0) || !(size > 0)) throw new InvalidArgumentError('price and size must be positive numbers');
  return { side, time, price, size };
}

/** Fee, fee asset and ids. Kraken and Coinbase report fees in the quote currency. */
function extras(get: Getter, ctx: RowContext, inst: Instrument): Pick<Fill, 'fee' | 'feeAsset' | 'id' | 'orderId'> {
  const fee = parseAmount(get('fee') || '0');
  const quoteFees = ctx.format === 'kraken' || ctx.format === 'coinbase';
  const feeAsset = get('feeAsset')?.toUpperCase() || fee.asset || (quoteFees ? inst.quote : undefined);
  const id = get('id');
  const orderId = get('orderId');
  return {
    fee: Number.isFinite(fee.value) ? Math.abs(fee.value) : 0,
    ...(feeAsset ? { feeAsset } : {}),
    ...(id ? { id } : {}),
    ...(orderId ? { orderId } : {}),
  };
}

function rowFill(row: string[], ctx: RowContext): Fill {
  const get = getter(row, ctx);
  const inst = rowInstrument(get, ctx);
  return { provider: ctx.provider, instrument: inst, ...core(get, ctx), ...extras(get, ctx, inst) };
}

function detectDelimiter(text: string): string {
  const first = text.slice(0, text.search(/\r?\n/) >>> 0 || text.length);
  const counts = [',', ';', '\t'].map((d) => [d, first.split(d).length] as const);
  return counts.sort((a, b) => b[1] - a[1])[0]![0];
}

/**
 * Fills from a CSV export: Kraken "Trades", Coinbase "Fills" and Binance "Trade History" headers are recognized,
 * other files are mapped by usual column names (time, side, price, size, symbol, fee…) or by `options.mapping`.
 * Unreadable rows are reported in `skipped`, never silently dropped.
 */
export function fillsFromCsv(text: string, options: CsvImportOptions = {}): CsvImport {
  const rows = parseCsv(text, options.delimiter ?? detectDelimiter(text));
  const headers = (rows.shift() ?? []).map((h) => h.trim());
  if (headers.length === 0) throw new InvalidArgumentError('CSV: empty file');
  const format = detectFormat(headers);
  const mapping = detectMapping(headers, format, options.mapping ?? {});
  if (!mapping.symbol && !options.instrument) throw new InvalidArgumentError('CSV: no symbol column; pass options.instrument (or options.mapping.symbol)');
  const fixed = options.instrument === undefined ? undefined : toInstrument(options.instrument);
  const ctx: RowContext = {
    format,
    provider: options.provider ?? (format === 'generic' || format === 'tickwire' ? 'csv' : format),
    mapping,
    index: new Map(headers.map((h, i) => [h, i] as const)),
    options,
    ...(fixed ? { fixed } : {}),
  };
  const fills: Fill[] = [];
  const skipped: CsvImport['skipped'] = [];
  rows.forEach((row, i) => {
    try {
      const fill = rowFill(row, ctx);
      if (format === 'tickwire') {
        const p = row[ctx.index.get(headers.find((h) => norm(h) === 'provider')!)!]?.trim();
        if (p && !options.provider) fill.provider = p;
      }
      fills.push(fill);
    } catch (error) {
      skipped.push({ line: i + 2, reason: (error as Error).message });
    }
  });
  return { fills: sortFills(fills), format, mapping, skipped };
}

/** Fills as CSV, in the format `fillsFromCsv` reads back. */
export function fillsToCsv(fills: Iterable<Fill>): string {
  const esc = (v: string | number | undefined) => {
    const s = v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = ['provider,symbol,time,side,price,size,fee,feeAsset,id,orderId'];
  for (const f of fills) {
    lines.push([f.provider, f.instrument.symbol, new Date(f.time).toISOString(), f.side, f.price, f.size, f.fee, f.feeAsset, f.id, f.orderId].map(esc).join(','));
  }
  return lines.join('\n') + '\n';
}
