// Tests that an upstream fetch error inside backfillPrices' while loop propagates
// out of the function (audit #3967). backfillPrices calls fetchSahkotinPrices on
// every chunk; fetchSahkotinPrices throws on a non-ok response, and a rejected
// fetch propagates unchanged. Neither is swallowed by the loop — so a failing
// chunk must reject the whole backfill (rather than silently terminating as if
// history ran out, or spinning), whether it fails on the very first chunk or
// after earlier chunks already succeeded. Each failure here is retryable (5xx
// or a rejected fetch), so fetchUpstreamJson retries it first; fake timers step
// through that schedule, and the error that propagates is the last attempt's.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { backfillPrices } from './sahkotin.js';
import { okJson, failedResponse as failed } from '../test-support/fetch-stub.js';
import { makeCountingInsertDb as countingDb } from '../test-support/fake-db.js';
import { rejectionMessage } from '../test-support/settle-timers.js';
import { UPSTREAM_RETRY_DELAYS_MS } from '../utils/upstream-retry.js';

const ATTEMPTS = UPSTREAM_RETRY_DELAYS_MS.length + 1;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('backfillPrices fetch-error propagation (audit #3967)', () => {
  it('rejects with the sahkotin error when the first chunk fails, never touching the DB', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => failed(503, 'Service Unavailable')));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { db, state } = countingDb();

    expect(await rejectionMessage(backfillPrices(db, { maxChunks: 1000, requestDelayMs: 0 })))
      .toBe('sahkotin.fi API error: 503 Service Unavailable');
    expect(state.inserts).toBe(0); // failed before any upsert
  });

  it('propagates an error that occurs after earlier chunks already succeeded', async () => {
    // First chunk OK (and upserted), second chunk fails → the loop must reject
    // mid-walk, not stop quietly as if it had reached the start of history.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(okJson({ prices: [{ date: '2024-01-15T00:00:00Z', value: 50 }] }))
      .mockResolvedValue(failed(500, 'Internal Server Error'));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { db, state } = countingDb();

    // 2024-01-15 sits inside the 30-day chunk ending here, so the good chunk
    // is actually upserted (an out-of-window slot would skip the insert).
    expect(await rejectionMessage(backfillPrices(db, {
      walkBackFrom: new Date('2024-01-31T00:00:00.000Z'),
      maxChunks: 1000,
      requestDelayMs: 0,
    })))
      .toBe('sahkotin.fi API error: 500 Internal Server Error');
    expect(state.inserts).toBe(1); // exactly the one good chunk was written
    expect(fetchMock).toHaveBeenCalledTimes(1 + ATTEMPTS); // good chunk + every retry of the bad one
  });

  it('propagates a raw fetch rejection (network failure / timeout) from inside the loop', async () => {
    // A rejected fetch (e.g. an AbortSignal timeout or a network error) is
    // retried, then surfaces unchanged once the schedule is spent.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { db, state } = countingDb();

    expect(await rejectionMessage(backfillPrices(db, { maxChunks: 1000, requestDelayMs: 0 })))
      .toBe('network down');
    expect(state.inserts).toBe(0);
  });

  it('rejects on a 200 body without a prices array instead of stopping as end of history (finding #13900)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okJson({ error: 'quota exceeded' })));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { db, state } = countingDb();

    expect(await rejectionMessage(backfillPrices(db, { maxChunks: 1000, requestDelayMs: 0 })))
      .toBe('sahkotin.fi returned a payload without a prices array');
    expect(state.inserts).toBe(0);
    expect(log.mock.calls.flat().join('\n')).not.toContain('No more data available');
  });
});
