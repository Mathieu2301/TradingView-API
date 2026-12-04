import { InvalidArgumentError } from '../core/errors.js';
import { IbkrGateway } from './gateway.js';

type Values = Record<string, unknown>;
type Out = (value: unknown) => void;

export const IBKR_HELP = `Interactive Brokers (through your own Client Portal Gateway, https://localhost:5000; log in there first):
  tickwire ibkr status                  is the gateway logged in, which accounts, paper or not
  tickwire ibkr search <symbol|name>    contracts and their conids (--type FUT|STK|CASH)
  tickwire ibkr futures <root>          live contracts of a future, nearest first (ES, NQ, GC)
  tickwire ibkr contract <instrument>   the contract tickwire picks for AAPL, ES@2026-12, ES
  tickwire ibkr keepalive               keep the session open (tickles every minute; run it in the background)
Market data: provider ibkr (candles, quote). Paper orders: broker ibkr-paper. $IBKR_GATEWAY_URL, $IBKR_ACCOUNT_ID.`;

async function status(gw: IbkrGateway, out: Out): Promise<void> {
  const auth = await gw.authStatus();
  if (!auth.authenticated) return out({ ...auth, gateway: gw.baseUrl, hint: `log in at ${new URL(gw.baseUrl).origin} in a browser on this machine` });
  const accounts = await gw.ready();
  out({ ...auth, gateway: gw.baseUrl, ...accounts, account: await gw.account() });
}

async function keepalive(gw: IbkrGateway, out: Out): Promise<void> {
  await gw.ready();
  out({ keepalive: true, every: '60s' });
  for (;;) {
    await gw.sleep(60_000);
    try {
      await gw.tickle();
      const auth = await gw.authStatus();
      if (!auth.authenticated) {
        out({ time: new Date().toISOString(), authenticated: false, hint: 'log in to the gateway again (daily reset)' });
        gw.reset();
      }
    } catch (error) {
      out({ time: new Date().toISOString(), error: (error as Error).message });
    }
  }
}

export async function ibkrCommand(pos: string[], values: Values, out: Out): Promise<void> {
  const [, sub, arg] = pos;
  const gw = new IbkrGateway();
  switch (sub) {
    case 'status':
      return status(gw, out);
    case 'search':
      if (!arg) break;
      return out(await gw.search(arg, typeof values.type === 'string' ? { secType: values.type.toUpperCase() } : {}));
    case 'futures':
      if (!arg) break;
      return out(await gw.futures(arg));
    case 'contract':
      if (!arg) break;
      return out(await gw.contract(arg));
    case 'keepalive':
      return keepalive(gw, out);
    default:
      break;
  }
  throw new InvalidArgumentError('usage: tickwire ibkr status | search <text> | futures <root> | contract <instrument> | keepalive');
}
