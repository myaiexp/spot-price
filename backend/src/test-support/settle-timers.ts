// Run fake timers until a promise settles, for code that sleeps between retries.
import { vi } from 'vitest';

/**
 * Settle `p` while draining vitest fake timers (caller has called
 * vi.useFakeTimers()), returning `{ value }` or `{ error }`. The rejection
 * handler is attached before the timers run, so a retry loop that ends in a
 * throw never surfaces as an unhandled rejection.
 */
export async function settle<T>(p: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  const outcome = p.then((value) => ({ value }), (error: unknown) => ({ error }));
  await vi.runAllTimersAsync();
  return outcome;
}

/** Message of the error `p` rejects with (fails the test if it resolves). */
export async function rejectionMessage(p: Promise<unknown>): Promise<string> {
  const { error } = await settle(p);
  if (error === undefined) throw new Error('expected the promise to reject');
  return error instanceof Error ? error.message : String(error);
}
