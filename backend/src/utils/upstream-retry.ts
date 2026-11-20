// Upstream retry policy: which failures retry and how long to wait between tries.

/**
 * Wait before attempt 2, 3 and 4. A failed 15-min collect fires a health alert
 * and leaves the oneshot failed until the next timer run, but the observed
 * failures (spot-hinta "fetch failed", 429) answered again within seconds to
 * minutes. Four attempts with FETCH_TIMEOUT_MS each bound one run at roughly
 * 4 × 15 s + 50 s ≈ 110 s, well inside the 15-min cadence.
 */
export const UPSTREAM_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 30_000];

/**
 * Longest Retry-After we sit through inside one run. Past this the upstream is
 * asking for a pause the next timer run already provides, so fail now and let
 * that run try (the failure stays visible in the unit's status).
 */
export const MAX_RETRY_AFTER_MS = 30_000;

/**
 * 429 (rate limited) and 5xx are the upstream saying "not now"; any other 4xx
 * means the request itself is wrong and would fail the same way again.
 */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * Parse a Retry-After header (RFC 9110 §10.2.3): integer delta-seconds or an
 * HTTP-date. Returns ms to wait (a past date is 0), or null when absent or
 * unparseable — the caller then falls back to its own backoff.
 */
export function retryAfterMs(header: string | null, nowMs: number): number | null {
  if (header === null) return null;
  const value = header.trim();
  if (value === '') return null;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // Date.parse accepts bare numbers like "-5" or "1.5"; only a real date string gets here.
  if (/^[\d.+-]+$/.test(value)) return null;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - nowMs);
}

/**
 * Wait before the next attempt after failed attempt `retryIndex` (0-based), or
 * null to stop retrying: the schedule is spent, or the upstream's Retry-After
 * exceeds MAX_RETRY_AFTER_MS. Retry-After only ever lengthens the backoff step.
 */
export function retryDelayMs(retryIndex: number, retryAfter: number | null): number | null {
  const step = UPSTREAM_RETRY_DELAYS_MS[retryIndex];
  if (step === undefined) return null;
  if (retryAfter === null) return step;
  if (retryAfter > MAX_RETRY_AFTER_MS) return null;
  return Math.max(step, retryAfter);
}
