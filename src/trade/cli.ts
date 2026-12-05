import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { InvalidArgumentError } from '../core/errors.js';
import { defaultStateDir, engageKillSwitch, guard, releaseKillSwitch, type GuardLimits } from './guard.js';
import { solanaOptions } from '../solana/cli.js';
import { createBroker as create, LIVE_BROKER_IDS, SANDBOX_BROKER_IDS, UNSIGNED_BROKER_IDS } from './index.js';
import type { OrderRequest, OrderSide, OrderType, TimeInForce } from './types.js';

type Values = Record<string, unknown>;
type Out = (value: unknown) => void;

/** A broker by id; the Solana ones take the wallet and token names from the options. */
const brokerFor = (id: string, values: Values = {}) => create(id, id.toLowerCase().startsWith('solana') ? solanaOptions(values) : {});

export const TRADE_HELP = `Trading, on sandboxes or (with live: true in your limits) on your real-money account:
  tickwire account   <broker>
  tickwire positions <broker>
  tickwire orders    <broker> [--status open|closed|all] [--symbols BTC/USDT] [--since 1d] [--limit n]
  tickwire order place  <broker> <instrument> <buy|sell> <size> [--price p] [--stop p] [--tif gtc] [--client-id id] [--submit]
  tickwire order place  <broker> <instrument> <buy|sell> --notional <amount> [--submit]
  tickwire order cancel <broker> <order-id> [--symbols BTC/USDT]   (--all: every open order)
  tickwire kill [<broker>...] [--reason text]    refuse all new orders and cancel open ones; tickwire resume to undo

Sandbox brokers: ${SANDBOX_BROKER_IDS.join(', ')} (keys: APCA_API_KEY_ID/APCA_API_SECRET_KEY of the paper account,
BINANCE_TESTNET_API_KEY/BINANCE_TESTNET_API_SECRET from testnet.binance.vision; ibkr-paper: your gateway logged in
with the paper username; oanda-practice: OANDA_PRACTICE_TOKEN of an fxTrade Practice account).
Real money: ${LIVE_BROKER_IDS.join(', ')} (keys: ALPACA_LIVE_API_KEY_ID/ALPACA_LIVE_API_SECRET_KEY,
BINANCE_TRADE_API_KEY/BINANCE_TRADE_API_SECRET, OANDA_LIVE_TOKEN; ibkr-live: your gateway logged in with your live
username). Refused
unless the limits have "live": true, "dailyLossLimit" and "maxOrderSize".
On-chain: ${UNSIGNED_BROKER_IDS.join(', ')} builds unsigned swaps for your own wallet; solana-live signs with a hot wallet
(see Solana below).
order place is a dry run unless --submit: every limit is checked, nothing is sent. Limits come from
--guard <file.json>, $TICKWIRE_GUARD or <state dir>/guard.json, for example
{ "instruments": ["BTC/USDT"], "maxOrderNotional": 100, "maxOrderSize": 0.002, "maxPosition": 0.01, "dailyLossLimit": 50, "maxOrdersPerDay": 10 }.
State (kill switch, daily counters, journal.jsonl): $TICKWIRE_STATE or ~/.local/state/tickwire.`;

function need(pos: string[], n: number, usage: string): string[] {
  if (pos.length < n) throw new InvalidArgumentError(`usage: tickwire ${usage}`);
  return pos;
}

const symbols = (values: Values) => (typeof values.symbols === 'string' ? values.symbols.split(',').filter(Boolean) : undefined);

async function limits(values: Values): Promise<GuardLimits> {
  const path = (values.guard as string | undefined) ?? process.env.TICKWIRE_GUARD ?? join(await defaultStateDir(), 'guard.json');
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw new InvalidArgumentError(`No order limits at ${path}: write them there (see tickwire --help) or pass --guard <file.json>`);
  }
  try {
    return JSON.parse(text) as GuardLimits;
  } catch {
    throw new InvalidArgumentError(`${path} is not valid JSON`);
  }
}

const optNumber = (v: unknown, name: string): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new InvalidArgumentError(`--${name} must be a positive number`);
  return n;
};

function slippage(v: unknown): number {
  const n = Number(v);
  if (!(Number.isInteger(n) && n >= 0)) throw new InvalidArgumentError('--slippage is a whole number of basis points (30 = 0.3 %)');
  return n;
}

function request(pos: string[], values: Values): OrderRequest {
  const [, , , symbol, side, size] = need(pos, 5, 'order place <broker> <instrument> <buy|sell> <size>');
  if (side !== 'buy' && side !== 'sell') throw new InvalidArgumentError('side must be buy or sell');
  const notional = optNumber(values.notional, 'notional');
  const limit = optNumber(values.price, 'price');
  const stop = optNumber(values.stop, 'stop');
  return {
    instrument: symbol!,
    side: side as OrderSide,
    ...(notional !== undefined ? { notional } : { size: optNumber(size ?? '', 'size')! }),
    ...(limit !== undefined ? { limitPrice: limit } : {}),
    ...(stop !== undefined ? { stopPrice: stop } : {}),
    ...(typeof values.type === 'string' ? { type: values.type as OrderType } : {}),
    ...(typeof values.tif === 'string' ? { timeInForce: values.tif as TimeInForce } : {}),
    ...(typeof values['client-id'] === 'string' ? { clientOrderId: values['client-id'] } : {}),
    ...(values.slippage !== undefined ? { slippageBps: slippage(values.slippage) } : {}),
  };
}

async function orderCommand(pos: string[], values: Values, out: Out): Promise<void> {
  const [, sub, brokerId] = need(pos, 3, 'order place|cancel <broker> ...');
  const broker = brokerFor(brokerId!, values);
  if (sub === 'place') {
    const guarded = guard(broker, { ...(await limits(values)), dryRun: values.submit !== true });
    return out(await guarded.placeOrder(request(pos, values)));
  }
  if (sub !== 'cancel') throw new InvalidArgumentError('usage: tickwire order place|cancel <broker> ...');
  if (values.all) return out({ canceled: await broker.cancelAll(symbols(values)) });
  const [, , , id] = need(pos, 4, 'order cancel <broker> <order-id> [--symbols X] | --all');
  const order = await broker.cancelOrder({ id: id!, ...(symbols(values) ? { instrument: symbols(values)![0]! } : {}) });
  out(order ?? { canceled: false, reason: 'no such order' });
}

async function ordersCommand(pos: string[], values: Values, out: Out): Promise<void> {
  const [, brokerId] = need(pos, 2, 'orders <broker>');
  const status = (values.status as 'open' | 'closed' | 'all' | undefined) ?? 'open';
  if (!['open', 'closed', 'all'].includes(status)) throw new InvalidArgumentError('--status must be open, closed or all');
  const list = await brokerFor(brokerId!, values).listOrders({
    status,
    ...(symbols(values) ? { instruments: symbols(values)! } : {}),
    ...(values.since !== undefined ? { from: values.since as string } : {}),
    ...(values.limit !== undefined ? { limit: Number(values.limit) } : {}),
  });
  out({ broker: brokerId, status, count: list.length, orders: list });
}

async function killCommand(pos: string[], values: Values, out: Out): Promise<void> {
  await engageKillSwitch(typeof values.reason === 'string' ? values.reason : 'kill switch (command line)');
  const canceled: Record<string, number> = {};
  for (const id of pos.slice(1)) canceled[id] = await brokerFor(id, values).cancelAll();
  out({ killed: true, canceled });
}

async function resumeCommand(_pos: string[], _values: Values, out: Out): Promise<void> {
  await releaseKillSwitch();
  out({ killed: false });
}

export const TRADE_COMMANDS: Record<string, (pos: string[], values: Values, out: Out) => Promise<void>> = {
  account: async (pos, v, out) => out(await brokerFor(need(pos, 2, 'account <broker>')[1]!, v).getAccount()),
  positions: async (pos, v, out) => out(await brokerFor(need(pos, 2, 'positions <broker>')[1]!, v).getPositions()),
  orders: ordersCommand,
  order: orderCommand,
  kill: killCommand,
  resume: resumeCommand,
};
