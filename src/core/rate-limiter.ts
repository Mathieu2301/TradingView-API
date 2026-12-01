import { type Clock, systemClock } from './clock.js';
import { InvalidArgumentError } from './errors.js';

export interface RateLimitOptions {
  /** Maximum burst, in weight units. */
  capacity: number;
  /** Weight units regained per second. */
  refillPerSecond: number;
}

/**
 * Token bucket shared by every request of a provider instance.
 * Requests wait in FIFO order until enough weight is available, so the provider's limit is never exceeded
 * by this process. A rate-limit answer from the server can also pause the bucket (`pauseFor`).
 */
export class RateLimiter {
  readonly capacity: number;
  readonly refillPerSecond: number;
  private tokens: number;
  private last: number;
  private pausedUntil = 0;
  private chain: Promise<void> = Promise.resolve();
  private readonly clock: Clock;

  constructor(options: RateLimitOptions, clock: Clock = systemClock) {
    if (!(options.capacity > 0) || !(options.refillPerSecond > 0)) {
      throw new InvalidArgumentError('Rate limit capacity and refillPerSecond must be positive');
    }
    this.capacity = options.capacity;
    this.refillPerSecond = options.refillPerSecond;
    this.tokens = options.capacity;
    this.clock = clock;
    this.last = clock.now();
  }

  /** Weight currently available (after refill). */
  available(): number {
    this.refill();
    return this.tokens;
  }

  /** Block every request until `ms` from now (used after a 429 with Retry-After). */
  pauseFor(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, this.clock.now() + ms);
  }

  /** Wait until `weight` units are available, then consume them. */
  acquire(weight = 1, signal?: AbortSignal): Promise<void> {
    if (weight > this.capacity) {
      throw new InvalidArgumentError(`Request weight ${weight} exceeds rate limit capacity ${this.capacity}`);
    }
    const run = this.chain.then(() => this.take(weight, signal));
    // Keep the queue alive even if one waiter is aborted.
    this.chain = run.catch(() => undefined);
    return run;
  }

  private refill(): void {
    const now = this.clock.now();
    const elapsed = Math.max(0, now - this.last) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSecond);
    this.last = now;
  }

  private async take(weight: number, signal?: AbortSignal): Promise<void> {
    for (;;) {
      signal?.throwIfAborted();
      const pause = this.pausedUntil - this.clock.now();
      if (pause > 0) {
        await this.clock.sleep(pause, signal);
        continue;
      }
      this.refill();
      if (this.tokens >= weight) {
        this.tokens -= weight;
        return;
      }
      const waitMs = Math.ceil(((weight - this.tokens) / this.refillPerSecond) * 1000);
      await this.clock.sleep(waitMs, signal);
    }
  }
}
