// Tests fetchSahkotinPrices' 200 success path (audit #3965). The existing
// error-message test only covers the !ok branch (a thrown error); this covers a
// 200 response: the request is built correctly (endpoint + URL-encoded range,
// follow redirects, timeout), and a payload without a `prices` array throws
// (finding #13900): backfillPrices reads [] as "no more history", so only a
// real `prices: []` may return it.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchSahkotinPrices } from './sahkotin.js';
import { FETCH_TIMEOUT_MS } from '../utils/http.js';
import { firstCall } from '../test-support/mock-calls.js';
import { stubFetch as stubOkFetch } from '../test-support/fetch-stub.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fetchSahkotinPrices success path (audit #3965)', () => {
  it('returns the prices array from a well-formed response', async () => {
    const slots = [
      { date: '2024-01-01T00:00:00Z', value: 50 },
      { date: '2024-01-01T01:00:00Z', value: 42.5 },
    ];
    stubOkFetch({ prices: slots });

    const result = await fetchSahkotinPrices('2024-01-01T00:00:00Z', '2024-01-02T00:00:00Z');

    expect(result).toEqual(slots);
  });

  it('queries the sahkotin.fi prices endpoint with URL-encoded start/end', async () => {
    const fetchMock = stubOkFetch({ prices: [] });

    await fetchSahkotinPrices('2024-03-01T00:00:00+02:00', '2024-03-31T00:00:00+03:00');

    const url = firstCall(fetchMock)[0];
    expect(url).toContain('sahkotin.fi/prices');
    // The '+' in the ISO offsets must be percent-encoded, not sent raw — a raw
    // '+' is decoded server-side as a space and silently shifts the range.
    expect(url).toContain(`start=${encodeURIComponent('2024-03-01T00:00:00+02:00')}`);
    expect(url).toContain(`end=${encodeURIComponent('2024-03-31T00:00:00+03:00')}`);
    expect(url).not.toContain('+02:00');
    // The hourly series is the default; `quarter` is opt-in per call.
    expect(new URL(url).searchParams.has('quarter')).toBe(false);
  });

  it('follows redirects and attaches AbortSignal.timeout(FETCH_TIMEOUT_MS) (finding #7901)', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = stubOkFetch({ prices: [] });

    await fetchSahkotinPrices('2024-01-01T00:00:00Z', '2024-01-02T00:00:00Z');

    const opts = firstCall(fetchMock)[1];
    expect(opts?.redirect).toBe('follow');
    expect(timeoutSpy).toHaveBeenCalledWith(FETCH_TIMEOUT_MS);
    expect(opts?.signal).toBe(timeoutSpy.mock.results[0]?.value);
  });
});

describe('fetchSahkotinPrices malformed payload (finding #13900)', () => {
  // Each of these used to return [], which backfillPrices took as the end of
  // history: the walk stopped and the CLI exited 0 with history unwritten.
  it.each([
    ['an object without prices', {}],
    ['prices: null', { prices: null }],
    ['an error object', { error: 'rate limited' }],
    ['a bare array', [{ date: '2024-01-01T00:00:00Z', value: 1 }]],
    ['null', null],
    ['a string', 'maintenance'],
  ])('throws on %s', async (_label, body) => {
    stubOkFetch(body);
    await expect(fetchSahkotinPrices('a', 'b')).rejects.toThrow(
      'sahkotin.fi returned a payload without a prices array',
    );
  });
});
