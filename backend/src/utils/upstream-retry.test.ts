// Tests the upstream retry policy: which failures retry and how long to wait (idea #6164).
import { describe, it, expect } from 'vitest';
import {
  UPSTREAM_RETRY_DELAYS_MS,
  MAX_RETRY_AFTER_MS,
  isRetryableStatus,
  retryAfterMs,
  retryDelayMs,
} from './upstream-retry.js';

describe('isRetryableStatus', () => {
  it.each([429, 500, 502, 503, 504])('retries %i', (status) => {
    expect(isRetryableStatus(status)).toBe(true);
  });

  it.each([400, 401, 403, 404, 410, 422])('does not retry %i — the request itself is wrong', (status) => {
    expect(isRetryableStatus(status)).toBe(false);
  });
});

describe('retryAfterMs', () => {
  const NOW = Date.parse('2026-11-20T12:00:00.000Z');

  it('reads delta-seconds', () => {
    expect(retryAfterMs('20', NOW)).toBe(20_000);
    expect(retryAfterMs(' 0 ', NOW)).toBe(0);
  });

  it('reads an HTTP-date relative to now', () => {
    expect(retryAfterMs('Fri, 20 Nov 2026 12:00:12 GMT', NOW)).toBe(12_000);
  });

  it('clamps a past HTTP-date to 0', () => {
    expect(retryAfterMs('Fri, 20 Nov 2026 11:59:00 GMT', NOW)).toBe(0);
  });

  it('returns null for a missing or unparseable header', () => {
    expect(retryAfterMs(null, NOW)).toBeNull();
    expect(retryAfterMs('', NOW)).toBeNull();
    expect(retryAfterMs('soon', NOW)).toBeNull();
    expect(retryAfterMs('-5', NOW)).toBeNull();
    expect(retryAfterMs('1.5', NOW)).toBeNull();
  });
});

describe('retryDelayMs', () => {
  it('uses the backoff schedule when the upstream names no wait', () => {
    expect(retryDelayMs(0, null)).toBe(UPSTREAM_RETRY_DELAYS_MS[0]);
    expect(retryDelayMs(1, null)).toBe(UPSTREAM_RETRY_DELAYS_MS[1]);
  });

  it('waits the longer of Retry-After and the backoff step', () => {
    const step = UPSTREAM_RETRY_DELAYS_MS[0]!;
    expect(retryDelayMs(0, step + 1_000)).toBe(step + 1_000);
    expect(retryDelayMs(0, 1)).toBe(step);
  });

  it('gives up (null) when Retry-After exceeds the cap — the next timer run retries instead', () => {
    expect(retryDelayMs(0, MAX_RETRY_AFTER_MS)).toBe(MAX_RETRY_AFTER_MS);
    expect(retryDelayMs(0, MAX_RETRY_AFTER_MS + 1)).toBeNull();
  });

  it('gives up (null) once the schedule is spent', () => {
    expect(retryDelayMs(UPSTREAM_RETRY_DELAYS_MS.length, null)).toBeNull();
  });
});
