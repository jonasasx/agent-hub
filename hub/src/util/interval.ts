// A periodic pass that never overlaps itself (change compute-providers, A6 of the review): the managed timers (sleep check, reconcile, deactivation)
// call the providers and may take longer than their period; a tick that comes while the previous pass still runs is skipped, not stacked. A pass stuck
// longer than `stuckPeriods` periods (a call that never ends despite its deadline) is abandoned with a log: the next tick runs a new one (review 2).

export interface ExclusiveTimer {
  /** Runs the pass now unless it runs already (then resolves when that one ends). */
  run(): Promise<void>;
  stop(): void;
}

/** A pass is abandoned after this many periods without an end. */
export const STUCK_PERIODS = 5;

/**
 * A timer of `fn` every `ms` (unref'd); `ms <= 0` — no timer, `run()` still works. Errors go to `onError`, the timer goes on; a pass running longer than
 * `stuckPeriods × ms` is left to itself (`onStuck`) and a new one starts.
 */
export function everyExclusive(
  ms: number,
  fn: () => Promise<unknown>,
  onError: (err: unknown) => void,
  onStuck: (runningMs: number) => void = () => undefined,
  stuckPeriods = STUCK_PERIODS,
): ExclusiveTimer {
  let current: { done: Promise<void>; at: number } | null = null;
  const run = (): Promise<void> => {
    if (current) {
      const running = Date.now() - current.at;
      if (ms <= 0 || running < ms * stuckPeriods) return current.done;
      onStuck(running);
    }
    const entry: { done: Promise<void>; at: number } = { done: Promise.resolve(), at: Date.now() };
    entry.done = (async () => {
      try {
        await fn();
      } catch (err) {
        onError(err);
      }
    })().finally(() => {
      if (current === entry) current = null;
    });
    current = entry;
    return entry.done;
  };
  const timer = ms > 0 ? setInterval(() => void run(), ms) : null;
  timer?.unref();
  return {
    run,
    stop() {
      if (timer) clearInterval(timer);
    },
  };
}

/** The deactivation pass of the managed machines (D10): every minute, the spec promises the stop within 5 minutes. */
export const LIFECYCLE_EVERY_MS = 60_000;
