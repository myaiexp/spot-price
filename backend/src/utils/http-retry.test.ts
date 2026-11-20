// Tests fetchUpstreamJson's retry loop: transient failures are absorbed inside one run (idea #6164).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetchUpstreamJson } from './http.js';
import { UPSTREAM_RETRY_DELAYS_MS } from './upstream-retry.js';
import { okJson, failedResponse } from '../test-support/fetch-stub.js';
import { settle } from '../test-support/settle-timers.js';

const URL = 'https://example.test/p';
const SOURCE = 'example.fi';
const ATTEMPTS = UPSTREAM_RETRY_DELAYS_MS.length + 1;
const [FIRST_DELAY] = UPSTREAM_RETRY_DELAYS_MS as [number, ...number[]];

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stub(...results: Array<unknown>) {
  const fetchMock = vi.fn();
  for (const r of results) {
    if (r instanceof Error) fetchMock.mockRejectedValueOnce(r);
    else fetchMock.mockResolvedValueOnce(r);
  }
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('fetchUpstreamJson retry (idea #6164)', () => {
  it('retries a network rejection ("fetch failed") and returns the next good body', async () => {
    const fetchMock = stub(new TypeError('fetch failed'), okJson({ ok: 1 }));
    const { value } = await settle(fetchUpstreamJson(URL, SOURCE));
    expect(value).toEqual({ ok: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/example\.fi attempt 1\/\d+ failed \(fetch failed\); retrying in \d+ms/);
  });

  it('retries a timeout (AbortSignal.timeout rejects with TimeoutError)', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const fetchMock = stub(timeout, okJson([]));
    const { value } = await settle(fetchUpstreamJson(URL, SOURCE));
    expect(value).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives each attempt its own timeout signal', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = stub(new TypeError('fetch failed'), okJson([]));
    await settle(fetchUpstreamJson(URL, SOURCE));
    expect(timeoutSpy).toHaveBeenCalledTimes(2);
    const signals = fetchMock.mock.calls.map((c) => (c[1] as RequestInit).signal);
    expect(signals[0]).not.toBe(signals[1]);
  });

  it('retries 5xx and 429, waiting the schedule between attempts', async () => {
    const fetchMock = stub(
      failedResponse(503, 'Service Unavailable'),
      failedResponse(429, 'Too Many Requests'),
      okJson({ ok: 2 }),
    );
    const p = fetchUpstreamJson(URL, SOURCE);
    await vi.advanceTimersByTimeAsync(FIRST_DELAY - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const { value } = await settle(p);
    expect(value).toEqual({ ok: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('waits Retry-After when it is longer than the backoff step', async () => {
    const retryAfterS = FIRST_DELAY / 1000 + 10;
    const fetchMock = stub(
      failedResponse(429, 'Too Many Requests', { 'Retry-After': String(retryAfterS) }),
      okJson([]),
    );
    const p = fetchUpstreamJson(URL, SOURCE);
    await vi.advanceTimersByTimeAsync(FIRST_DELAY);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(retryAfterS * 1000 - FIRST_DELAY);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await settle(p);
  });

  it('fails at once when Retry-After asks for longer than one run should wait', async () => {
    const fetchMock = stub(failedResponse(429, 'Too Many Requests', { 'Retry-After': '3600' }));
    const { error } = await settle(fetchUpstreamJson(URL, SOURCE));
    expect(String(error)).toMatch(/example\.fi API error: 429 Too Many Requests/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws the last error after the schedule is spent — a real outage still fails the run', async () => {
    const fetchMock = stub(...Array.from({ length: ATTEMPTS }, () => failedResponse(502, 'Bad Gateway')));
    const { error } = await settle(fetchUpstreamJson(URL, SOURCE));
    expect((error as Error).message).toBe('example.fi API error: 502 Bad Gateway');
    expect(fetchMock).toHaveBeenCalledTimes(ATTEMPTS);
    expect(warn).toHaveBeenCalledTimes(ATTEMPTS - 1);
  });

  it('rethrows the original network error after the schedule is spent', async () => {
    const errors = Array.from({ length: ATTEMPTS }, (_, i) => new TypeError(`fetch failed ${i}`));
    const fetchMock = stub(...errors);
    const { error } = await settle(fetchUpstreamJson(URL, SOURCE));
    expect(error).toBe(errors[ATTEMPTS - 1]);
    expect(fetchMock).toHaveBeenCalledTimes(ATTEMPTS);
  });

  it('cancels the unread body of a retried response', async () => {
    const cancel = vi.fn(async () => {});
    const fetchMock = stub({ ...failedResponse(503, 'Service Unavailable'), body: { cancel } }, okJson([]));
    await settle(fetchUpstreamJson(URL, SOURCE));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('still retries when cancelling an errored body rejects', async () => {
    const cancel = vi.fn(async () => {
      throw new TypeError('stream errored');
    });
    const fetchMock = stub({ ...failedResponse(503, 'Service Unavailable'), body: { cancel } }, okJson({ ok: 3 }));
    const { value } = await settle(fetchUpstreamJson(URL, SOURCE));
    expect(value).toEqual({ ok: 3 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 4xx other than 429', async () => {
    const fetchMock = stub(failedResponse(404, 'Not Found'));
    const { error } = await settle(fetchUpstreamJson(URL, SOURCE));
    expect((error as Error).message).toBe('example.fi API error: 404 Not Found');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not retry a 200 whose body is not JSON', async () => {
    const fetchMock = stub({
      ...okJson(null),
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    });
    const { error } = await settle(fetchUpstreamJson(URL, SOURCE));
    expect(error).toBeInstanceOf(SyntaxError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
