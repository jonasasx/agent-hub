// Managed machines (change compute-providers, design D1, D14; blocker 1 of review 2): every call of a provider has a deadline. A provider that never
// answers (a lost connection to its API) must not hold a start, a stop or the passes of the hub (reconcile, sleep check, deactivation) forever: past the
// deadline the call is rejected and the provider gets an aborted `signal` (PoolContext.signal, the second argument of `check`) to drop its work.

/** D14 MANAGED_PROVIDER_CALL_TIMEOUT_SEC by default: list, stop, destroy, status, check (the start has the deadline of the start of the machine). */
export const PROVIDER_CALL_TIMEOUT_MS = 120_000;

/** The error of a call past its deadline. */
export class ProviderTimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`the provider did not answer ${what} within ${Math.round(ms / 1000)} s`);
  }
}

/** `fn(signal)` or a ProviderTimeoutError after `ms` (the signal is aborted then); a call that answers late is ignored. */
export async function withDeadline<T>(what: string, ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new ProviderTimeoutError(what, ms);
      ctl.abort(err);
      reject(err);
    }, ms);
    timer.unref();
  });
  // a provider that throws at once (not a rejected promise) fails the call the same way
  const call = Promise.resolve().then(() => fn(ctl.signal));
  // neither a call that ends after the deadline nor the deadline after an answer leaves a rejection nobody handles
  call.catch(() => undefined);
  late.catch(() => undefined);
  try {
    return await Promise.race([call, late]);
  } finally {
    clearTimeout(timer);
  }
}
