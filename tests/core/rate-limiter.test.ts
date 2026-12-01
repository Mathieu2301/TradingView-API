import { describe, expect, it } from 'vitest';
import { InvalidArgumentError, RateLimiter } from '../../src/index.js';
import { FakeClock, flush } from '../helpers.js';

describe('RateLimiter', () => {
  it('lets a burst through, then paces requests', async () => {
    const clock = new FakeClock();
    const limiter = new RateLimiter({ capacity: 3, refillPerSecond: 1 }, clock);
    const done: number[] = [];
    for (let i = 0; i < 5; i++) void limiter.acquire().then(() => done.push(i));
    await flush();
    expect(done).toEqual([0, 1, 2]);
    await clock.advance(999);
    expect(done).toEqual([0, 1, 2]);
    await clock.advance(1);
    expect(done).toEqual([0, 1, 2, 3]);
    await clock.advance(1000);
    expect(done).toEqual([0, 1, 2, 3, 4]);
  });

  it('counts request weights', async () => {
    const clock = new FakeClock();
    const limiter = new RateLimiter({ capacity: 10, refillPerSecond: 5 }, clock);
    await limiter.acquire(8);
    expect(limiter.available()).toBeCloseTo(2);
    let done = false;
    void limiter.acquire(4).then(() => (done = true));
    await flush();
    expect(done).toBe(false);
    await clock.advance(400);
    expect(done).toBe(true);
  });

  it('keeps FIFO order: a heavy request is not starved by light ones', async () => {
    const clock = new FakeClock();
    const limiter = new RateLimiter({ capacity: 5, refillPerSecond: 1 }, clock);
    await limiter.acquire(5);
    const order: string[] = [];
    void limiter.acquire(5).then(() => order.push('heavy'));
    void limiter.acquire(1).then(() => order.push('light'));
    for (let i = 0; i < 7; i++) await clock.advance(1000);
    expect(order).toEqual(['heavy', 'light']);
  });

  it('pauses after a server rate limit', async () => {
    const clock = new FakeClock();
    const limiter = new RateLimiter({ capacity: 10, refillPerSecond: 10 }, clock);
    limiter.pauseFor(5000);
    let done = false;
    void limiter.acquire().then(() => (done = true));
    await clock.advance(4999);
    expect(done).toBe(false);
    await clock.advance(1);
    expect(done).toBe(true);
  });

  it('can be aborted without blocking the queue', async () => {
    const clock = new FakeClock();
    const limiter = new RateLimiter({ capacity: 1, refillPerSecond: 1 }, clock);
    await limiter.acquire();
    const controller = new AbortController();
    const aborted = limiter.acquire(1, controller.signal);
    let next = false;
    void limiter.acquire().then(() => (next = true));
    controller.abort(new Error('stop'));
    await expect(aborted).rejects.toThrow('stop');
    await clock.advance(1000);
    expect(next).toBe(true);
  });

  it('rejects impossible settings', () => {
    expect(() => new RateLimiter({ capacity: 0, refillPerSecond: 1 })).toThrow(InvalidArgumentError);
    expect(() => new RateLimiter({ capacity: 2, refillPerSecond: 1 }).acquire(3)).toThrow(InvalidArgumentError);
  });
});
