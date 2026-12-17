// compute-providers, A6 of the review: a periodic pass of the managed machines never overlaps itself — a tick while the previous pass runs is skipped.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIFECYCLE_EVERY_MS, everyExclusive } from './interval.js';

describe('everyExclusive', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a tick while the pass runs is skipped; the next tick after its end runs it again', async () => {
    vi.useFakeTimers();
    let running = 0;
    let most = 0;
    let calls = 0;
    const release: Array<() => void> = [];
    const timer = everyExclusive(
      100,
      () =>
        new Promise<void>(resolve => {
          calls++;
          running++;
          most = Math.max(most, running);
          release.push(() => {
            running--;
            resolve();
          });
        }),
      () => undefined,
    );
    await vi.advanceTimersByTimeAsync(350);
    expect(calls).toBe(1);
    release.shift()!();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    expect(most).toBe(1);
    timer.stop();
  });

  it('a failed pass goes to onError and the timer goes on; run() joins a pass that runs', async () => {
    vi.useFakeTimers();
    const errors: unknown[] = [];
    let n = 0;
    const timer = everyExclusive(
      100,
      async () => {
        n++;
        if (n === 1) throw new Error('provider down');
      },
      err => void errors.push(err),
    );
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(100);
    expect(n).toBe(2);
    expect((errors[0] as Error).message).toBe('provider down');
    const a = timer.run();
    const b = timer.run();
    expect(a).toBe(b);
    await a;
    timer.stop();
  });

  it('a pass stuck longer than 5 periods is abandoned with a log, the next tick runs a new one', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const stuck: number[] = [];
    const timer = everyExclusive(
      100,
      () => {
        calls++;
        return calls === 1 ? new Promise<void>(() => undefined) : Promise.resolve();
      },
      () => undefined,
      ms => void stuck.push(ms),
    );
    await vi.advanceTimersByTimeAsync(450);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toBe(2);
    expect(stuck).toHaveLength(1);
    expect(stuck[0]).toBeGreaterThanOrEqual(500);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(3);
    timer.stop();
  });

  it('the deactivation pass runs every minute (the spec: a stop within 5 minutes)', () => {
    expect(LIFECYCLE_EVERY_MS).toBeLessThanOrEqual(60_000);
  });
});
