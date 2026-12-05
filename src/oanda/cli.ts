import { InvalidArgumentError } from '../core/errors.js';
import { OandaClient, type OandaEnvironment, defaultEnvironment } from './client.js';
import { oandaAccount } from './broker.js';
import { OandaProvider } from './provider.js';

type Values = Record<string, unknown>;
type Out = (value: unknown) => void;

export const OANDA_HELP = `OANDA (forex, metals, CFDs; your own personal access token, practice by default):
  tickwire oanda accounts                     accounts of the token, practice or live
  tickwire oanda account                      balance, NAV, margin available
  tickwire oanda instruments [--type METAL]   what the account can trade (CURRENCY, METAL, CFD)
  tickwire oanda instrument <EUR/USD>         pip, unit precision, minimum size, margin rate
Add --live to use the live account (OANDA_LIVE_TOKEN) instead of practice (OANDA_PRACTICE_TOKEN); OANDA_ENVIRONMENT=live
does the same for the oanda provider. Market data: provider oanda (candles, quote). Orders: brokers oanda-practice and
oanda-live. History: tickwire trades import oanda-practice | oanda.`;

export async function oandaCommand(pos: string[], values: Values, out: Out): Promise<void> {
  const [, sub, arg] = pos;
  const environment: OandaEnvironment = values.live ? 'live' : defaultEnvironment();
  const client = new OandaClient('oanda', { environment });
  const provider = new OandaProvider({ client });
  switch (sub) {
    case 'accounts': {
      const list = await client.accounts();
      return out({ environment, accounts: list.map((a) => ({ ...a, practice: environment === 'practice' })) });
    }
    case 'account': {
      const id = await client.accountId();
      return out({ environment, id, ...oandaAccount(await client.call('GET', `/v3/accounts/${id}/summary`), 'oanda', environment === 'practice') });
    }
    case 'instruments':
      return out(await provider.instruments(typeof values.type === 'string' ? values.type : undefined));
    case 'instrument':
      if (!arg) break;
      return out(await provider.instrumentInfo(arg));
    default:
      break;
  }
  throw new InvalidArgumentError('usage: tickwire oanda accounts | account | instruments [--type CURRENCY|METAL|CFD] | instrument <pair> [--live]');
}
