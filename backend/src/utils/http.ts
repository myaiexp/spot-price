// Shared helpers for upstream price-API calls: timed JSON fetch + safe error formatting.
import { UPSTREAM_RETRY_DELAYS_MS, isRetryableStatus, retryAfterMs, retryDelayMs } from './upstream-retry.js';

/**
 * Abort an upstream price-API request after this many ms. The payloads are small
 * JSON, so a hung or stalled upstream — not a slow-but-progressing one — is the
 * only thing this bound guards against; it stops collection from blocking forever.
 */
export const FETCH_TIMEOUT_MS = 15_000;

/**
 * Max length of an upstream HTTP statusText we'll echo into a log/error message.
 * A legitimate reason phrase ("Internal Server Error", "Service Unavailable") is
 * well under this; the bound stops a hostile/garbage upstream from flooding logs.
 */
const MAX_STATUS_TEXT_LEN = 100;

/**
 * Sanitize an upstream-controlled HTTP statusText before it enters an error or
 * log message. The reason phrase is copied verbatim from the upstream response
 * line, so treat it as untrusted: replace every control character — C0 (incl.
 * CR/LF/TAB, which could forge or split log lines), DEL, and C1 — with a space,
 * collapse the resulting runs, and bound the length. Returns '' when nothing
 * printable survives, so callers can drop it and keep just the status code.
 */
export function sanitizeStatusText(statusText: string): string {
  let out = '';
  for (const ch of statusText) {
    const code = ch.codePointAt(0) ?? 0;
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    out += isControl ? ' ' : ch;
  }
  return out.replace(/ +/g, ' ').trim().slice(0, MAX_STATUS_TEXT_LEN);
}

/**
 * Format an upstream HTTP failure into a safe, bounded error suffix. Keeps the
 * status CODE verbatim (the useful diagnostic) and appends the statusText only
 * after sanitizing it — so upstream-controlled text can't inject into logs.
 */
export function httpErrorDetail(response: Response): string {
  const detail = sanitizeStatusText(response.statusText);
  return detail ? `${response.status} ${detail}` : String(response.status);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// One-line reason for a retry warning: the error message, or the value itself.
const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * GET an upstream price API and return its parsed JSON body as `unknown` —
 * callers own shape validation. Every collector fetches through here so the
 * timeout, redirect policy, retry policy and error wording are defined once:
 *   - AbortSignal.timeout(FETCH_TIMEOUT_MS) bounds each hung attempt;
 *   - redirect 'follow' is fetch's default, stated so a policy change is a
 *     visible edit (the sahkotin.fi backfill was written against a redirecting
 *     endpoint);
 *   - a non-2xx response throws `<sourceName> API error: <status> <text>` with
 *     the statusText sanitized by httpErrorDetail;
 *   - a transient failure (fetch() rejecting — network error or timeout — or a
 *     429/5xx) is retried per upstream-retry.ts, logging each retry. When the
 *     schedule is spent the last error is thrown unchanged, so a real outage
 *     still fails the run. A 200 whose body is not JSON is not retried.
 */
export async function fetchUpstreamJson(url: string, sourceName: string): Promise<unknown> {
  const attempts = UPSTREAM_RETRY_DELAYS_MS.length + 1;
  for (let retryIndex = 0; ; retryIndex++) {
    let response: Response | undefined;
    let failure: unknown;
    let retryAfter: number | null = null;
    try {
      // Each attempt gets its own timeout signal; a spent one would abort at once.
      response = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      failure = err; // no response at all: network error or timeout
    }

    if (response) {
      if (response.ok) return response.json();
      failure = new Error(`${sourceName} API error: ${httpErrorDetail(response)}`);
      if (!isRetryableStatus(response.status)) throw failure;
      // Release the unread error body so undici can reuse the connection.
      await response.body?.cancel().catch(() => {});
      retryAfter = retryAfterMs(response.headers.get('retry-after'), Date.now());
    }

    const delay = retryDelayMs(retryIndex, retryAfter);
    if (delay === null) throw failure;
    console.warn(
      `${sourceName} attempt ${retryIndex + 1}/${attempts} failed (${describe(failure)}); retrying in ${delay}ms`,
    );
    await sleep(delay);
  }
}
