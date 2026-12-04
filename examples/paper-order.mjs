// Place one guarded order on a sandbox account, read it back, and show the fills as round trips.
// Run: node examples/paper-order.mjs binance-testnet        (BINANCE_TESTNET_API_KEY / _SECRET from testnet.binance.vision)
//      node examples/paper-order.mjs alpaca-paper           (APCA_API_KEY_ID / APCA_API_SECRET_KEY of a paper account)
//      add --submit to send it; without it, the order is only checked (dry run).
import { createBroker, guard, OrderRefusedError, roundTrips } from 'tickwire';

const id = process.argv[2] ?? 'binance-testnet';
const submit = process.argv.includes('--submit');
const symbol = id === 'alpaca-paper' ? 'BTC/USD' : 'BTC/USDT';

const broker = guard(createBroker(id), {
  instruments: [symbol],
  maxOrderNotional: 50,
  maxOrdersPerDay: 5,
  dailyLossLimit: 25,
  dryRun: !submit,
  onEvent: (e) => console.log(e.action, e.reason ?? '', e.message ?? ''),
});

const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
try {
  // The same client id on a rerun returns the first order instead of buying twice.
  const r = await broker.placeOrder({ instrument: symbol, side: 'buy', notional: 20, clientOrderId: `example-${day}` });
  console.log(r.status, r.status === 'dry_run' ? r.proposal : r.order);
} catch (error) {
  if (!(error instanceof OrderRefusedError)) throw error;
  console.log(`refused (${error.reason}): ${error.message}`);
}

const account = await broker.broker.getAccount();
console.log({ equity: account.equity, cash: account.cash, currency: account.currency });
const fills = await broker.broker.fills({ from: '7d', instruments: [symbol] });
console.log(`${fills.length} fills this week`, roundTrips(fills).trips.length, 'round trips');
