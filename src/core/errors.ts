/** Base class of every error thrown by tickwire. */
export class TickwireError extends Error {
  override readonly name: string = 'TickwireError';
  /** Provider id (`binance`, `kraken`…) when the error comes from a provider. */
  readonly provider?: string;

  constructor(message: string, options: { provider?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    if (options.provider !== undefined) this.provider = options.provider;
  }
}

/** Invalid argument given by the caller (unknown timeframe, bad instrument, from > to…). */
export class InvalidArgumentError extends TickwireError {
  override readonly name = 'InvalidArgumentError';
}

/** The provider does not support this feature or timeframe. */
export class NotSupportedError extends TickwireError {
  override readonly name = 'NotSupportedError';
}

/** Missing or rejected credentials. */
export class AuthenticationError extends TickwireError {
  override readonly name = 'AuthenticationError';
}

/** The request could not reach the provider (DNS, TCP, TLS, timeout). */
export class NetworkError extends TickwireError {
  override readonly name = 'NetworkError';
}

/** The provider answered with a rate limit (HTTP 429/418 or equivalent). */
export class RateLimitError extends TickwireError {
  override readonly name = 'RateLimitError';
  /** Delay suggested by the provider before retrying, in ms. */
  readonly retryAfterMs?: number;

  constructor(message: string, options: { provider?: string; cause?: unknown; retryAfterMs?: number } = {}) {
    super(message, options);
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

/** The provider answered with an error (unknown symbol, server error, unexpected payload). */
export class ProviderError extends TickwireError {
  override readonly name = 'ProviderError';
  /** HTTP status, when the error comes from an HTTP response. */
  readonly status?: number;
  /** Provider error code, when it gives one. */
  readonly code?: string;

  constructor(message: string, options: { provider?: string; cause?: unknown; status?: number; code?: string } = {}) {
    super(message, options);
    if (options.status !== undefined) this.status = options.status;
    if (options.code !== undefined) this.code = options.code;
  }
}

/** Why the order guard refused an order. */
export type RefusalReason =
  | 'live'
  | 'kill_switch'
  | 'instrument'
  | 'size'
  | 'notional'
  | 'position'
  | 'short'
  | 'daily_loss'
  | 'daily_orders'
  | 'price_unknown'
  | 'not_confirmed'
  | 'invalid'
  | 'mint'
  | 'slippage'
  | 'priority_fee'
  | 'price_impact'
  | 'simulation'
  | 'transaction';

/** The order guard refused an order, or a broker was pointed at a live (real-money) endpoint. Nothing was sent. */
export class OrderRefusedError extends TickwireError {
  override readonly name = 'OrderRefusedError';
  readonly reason: RefusalReason;

  constructor(message: string, options: { provider?: string; reason: RefusalReason }) {
    super(message, options);
    this.reason = options.reason;
  }
}
