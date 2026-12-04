import { InvalidArgumentError, NetworkError, OrderRefusedError, ProviderError } from '../core/errors.js';
import { instrument as toInstrument } from '../core/instrument.js';
import type { NormalizedOrder, Order, OrderRequest, OrderType, TimeInForce } from './types.js';

/**
 * Hosts orders may be sent to. This version ships no way to add a live (real-money) host: a broker pointed
 * anywhere else refuses to start.
 */
export const SANDBOX_HOSTS: readonly string[] = ['paper-api.alpaca.markets', 'testnet.binance.vision'];

/** Hosts allowed in tests and local mocks, never on a network. */
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/** Throws OrderRefusedError unless `baseUrl` is a known sandbox (or a local mock). */
export function assertSandbox(broker: string, baseUrl: string): string {
  let host: string;
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    throw new InvalidArgumentError(`${broker}: invalid base URL ${baseUrl}`);
  }
  if (!SANDBOX_HOSTS.includes(host) && !LOCAL.test(host)) {
    throw new OrderRefusedError(
      `${broker}: ${host} is not a paper or testnet endpoint. This version of tickwire only trades on ${SANDBOX_HOSTS.join(' and ')}; live trading is not available.`,
      { provider: broker, reason: 'live' },
    );
  }
  return host;
}

const CLIENT_ID = /^[A-Za-z0-9_-]{1,36}$/;

/** A fresh client order id, `tw-` and 24 random hex digits. */
export function newClientOrderId(): string {
  return `tw-${globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

function positive(value: number | undefined, name: string): void {
  if (value !== undefined && !(Number.isFinite(value) && value > 0)) throw new InvalidArgumentError(`${name} must be a positive number`);
}

function orderType(request: OrderRequest): OrderType {
  const type = request.type ?? (request.limitPrice !== undefined ? (request.stopPrice !== undefined ? 'stop_limit' : 'limit') : request.stopPrice !== undefined ? 'stop' : 'market');
  if (!['market', 'limit', 'stop', 'stop_limit'].includes(type)) throw new InvalidArgumentError(`Unknown order type "${type}"`);
  const needsLimit = type === 'limit' || type === 'stop_limit';
  const needsStop = type === 'stop' || type === 'stop_limit';
  if (needsLimit !== (request.limitPrice !== undefined)) throw new InvalidArgumentError(`A ${type} order ${needsLimit ? 'needs' : 'takes no'} limitPrice`);
  if (needsStop !== (request.stopPrice !== undefined)) throw new InvalidArgumentError(`A ${type} order ${needsStop ? 'needs' : 'takes no'} stopPrice`);
  return type;
}

/** Defaults and local checks shared by every broker. */
export function normalizeRequest(request: OrderRequest, defaultTif: (type: OrderType, crypto: boolean) => TimeInForce): NormalizedOrder {
  const inst = toInstrument(request.instrument);
  if (request.side !== 'buy' && request.side !== 'sell') throw new InvalidArgumentError(`side must be buy or sell, got ${String(request.side)}`);
  const type = orderType(request);
  if ((request.size === undefined) === (request.notional === undefined)) throw new InvalidArgumentError('Give either size or notional');
  if (request.notional !== undefined && type !== 'market') throw new InvalidArgumentError('notional is for market orders only');
  positive(request.size, 'size');
  positive(request.notional, 'notional');
  positive(request.limitPrice, 'limitPrice');
  positive(request.stopPrice, 'stopPrice');
  const clientOrderId = request.clientOrderId ?? newClientOrderId();
  if (!CLIENT_ID.test(clientOrderId)) throw new InvalidArgumentError('clientOrderId: 1 to 36 letters, digits, - or _');
  return {
    instrument: inst,
    side: request.side,
    type,
    timeInForce: request.timeInForce ?? defaultTif(type, inst.assetClass === 'crypto'),
    clientOrderId,
    ...(request.size !== undefined ? { size: request.size } : {}),
    ...(request.notional !== undefined ? { notional: request.notional } : {}),
    ...(request.limitPrice !== undefined ? { limitPrice: request.limitPrice } : {}),
    ...(request.stopPrice !== undefined ? { stopPrice: request.stopPrice } : {}),
  };
}

/** Plain decimal string for a quantity or price (no exponent). */
export function decimal(value: number): string {
  if (Number.isInteger(value)) return String(value);
  const s = value.toFixed(12).replace(/0+$/, '');
  return s.endsWith('.') ? s.slice(0, -1) : s;
}

/** Did the request maybe reach the broker without us seeing the answer? */
function uncertain(error: unknown): boolean {
  return error instanceof NetworkError || (error instanceof ProviderError && error.status !== undefined && error.status >= 500);
}

/**
 * Send an order at most once per attempt, and never twice: when the outcome is unknown (timeout, 5xx) or the
 * broker says the client id is taken, look the order up by its client id before trying again.
 */
export async function placeOnce(
  send: () => Promise<Order>,
  lookup: () => Promise<Order | undefined>,
  isDuplicate: (error: unknown) => boolean,
  attempts = 2,
): Promise<Order> {
  for (let i = 1; ; i++) {
    try {
      return await send();
    } catch (error) {
      if (!uncertain(error) && !isDuplicate(error)) throw error;
      const found = await lookup().catch(() => undefined);
      if (found) return found;
      if (isDuplicate(error) || i >= attempts) throw error;
    }
  }
}

/** Drop the keys whose value is undefined, so optional fields are absent rather than undefined. */
export function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}
