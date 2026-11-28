// Tests that backfillPrices fetches the 15-min series for chunks after the
// market's 15-min go-live and hourly before it (idea #8210). sahkotin.fi's
// `?quarter` repeats each hourly value four times before the go-live, so the
// chunk that crosses it is clamped to start exactly there.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { backfillPrices, QUARTER_RESOLUTION_START } from './sahkotin.js';
import { okJson } from '../test-support/fetch-stub.js';
import { makeCapturingInsertDb } from '../test-support/fake-db.js';

const QUARTER_MS = 15 * 60 * 1000;
const CHUNK_MS = 30 * 24 * 60 * 60 * 1000;

interface Requested {
  start: string;
  end: string;
  quarter: boolean;
}

function requested(url: string): Requested {
  const params = new URL(url).searchParams;
  return { start: params.get('start') ?? '', end: params.get('end') ?? '', quarter: params.has('quarter') };
}

// Answers every chunk with one slot per quarter (quarter mode) or per hour, so
// the walk runs until `chunksBeforeEmpty` chunks have been served.
function stubWalk(chunksBeforeEmpty: number) {
  let chunks = 0;
  const fetchMock = vi.fn(async (url: string) => {
    chunks += 1;
    if (chunks > chunksBeforeEmpty) return okJson({ prices: [] });
    const { end, quarter } = requested(url);
    const endMs = Date.parse(end);
    const step = quarter ? QUARTER_MS : 4 * QUARTER_MS;
    return okJson({ prices: [{ date: new Date(endMs - step).toISOString(), value: 40 }] });
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('backfillPrices resolution by date (idea #8210)', () => {
  it('pins the go-live to CET midnight of 2025-10-01', () => {
    expect(QUARTER_RESOLUTION_START.toISOString()).toBe('2025-09-30T22:00:00.000Z');
  });

  it('asks for quarters after the go-live, clamps the crossing chunk, and goes hourly before it', async () => {
    // Helsinki midnight of 2026-03-06, the live collector's first 15-min day.
    const walkBackFrom = new Date('2026-03-05T22:00:00.000Z');
    const fetchMock = stubWalk(8);
    const { db } = makeCapturingInsertDb();

    await backfillPrices(db, { walkBackFrom, maxChunks: 20, requestDelayMs: 0 });

    const windows = fetchMock.mock.calls.map((call) => requested(call[0] as string));
    const goLive = QUARTER_RESOLUTION_START.toISOString();
    const crossing = windows.findIndex((w) => w.start === goLive);
    expect(crossing).toBeGreaterThan(0);

    // Every chunk ending after the go-live is the 15-min series and starts no
    // earlier than it; every chunk from there back is hourly.
    for (const [i, w] of windows.entries()) {
      expect(w.quarter).toBe(i <= crossing);
      if (i <= crossing) expect(Date.parse(w.start)).toBeGreaterThanOrEqual(Date.parse(goLive));
    }
    expect(windows[crossing + 1].end).toBe(goLive);
    expect(Date.parse(windows[crossing].end) - Date.parse(windows[crossing].start)).toBeLessThan(CHUNK_MS);
    for (let i = 0; i < windows.length - 1; i++) {
      expect(windows[i + 1].end).toBe(windows[i].start);
    }
  });

  it('writes the :15/:30/:45 quarters a post-go-live chunk returns', async () => {
    const walkBackFrom = new Date('2025-11-10T11:00:00.000Z');
    let chunks = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        chunks += 1;
        if (chunks > 1) return okJson({ prices: [] });
        return okJson({
          prices: [109, 106.18, 102.16, 100.67].map((value, i) => ({
            date: new Date(Date.parse('2025-11-10T10:00:00.000Z') + i * QUARTER_MS).toISOString(),
            value,
          })),
        });
      }),
    );
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { db, captured } = makeCapturingInsertDb();

    await backfillPrices(db, { walkBackFrom, maxChunks: 20, requestDelayMs: 0 });

    const rows = captured.rows as Array<{ datetime: string; priceNoTax: string }>;
    expect(rows.map((r) => [r.datetime, r.priceNoTax])).toEqual([
      ['2025-11-10T10:00:00.000Z', '0.10900'],
      ['2025-11-10T10:15:00.000Z', '0.10618'],
      ['2025-11-10T10:30:00.000Z', '0.10216'],
      ['2025-11-10T10:45:00.000Z', '0.10067'],
    ]);
  });

  it('never asks for quarters when the walk starts at or before the go-live', async () => {
    const fetchMock = stubWalk(3);
    const { db } = makeCapturingInsertDb();

    await backfillPrices(db, { walkBackFrom: QUARTER_RESOLUTION_START, maxChunks: 20, requestDelayMs: 0 });

    const windows = fetchMock.mock.calls.map((call) => requested(call[0] as string));
    expect(windows.every((w) => !w.quarter)).toBe(true);
    for (const w of windows) expect(Date.parse(w.end) - Date.parse(w.start)).toBe(CHUNK_MS);
  });
});
