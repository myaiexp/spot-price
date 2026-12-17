// Tests sahkotin slot filtering and all-invalid abort (finding #7131, #7116).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchSahkotinPrices, backfillPrices } from './sahkotin.js';
import { makeCapturingInsertDb as capturingDb, makeCountingInsertDb as countingDb } from '../test-support/fake-db.js';
import { stubFetch, okJson } from '../test-support/fetch-stub.js';

const RANGE = ['2024-01-01T00:00:00Z', '2024-01-31T00:00:00Z'] as const;

// goodSlot() is 2024-01-01T00:00Z onward. That instant is the inclusive start of
// the 30-day chunk ending here, so the half-open write filter keeps those rows.
const GOOD_SLOT_WINDOW_END = new Date('2024-01-31T00:00:00.000Z');

function goodSlot(hour: number, value = 50) {
  return { date: `2024-01-01T${String(hour).padStart(2, '0')}:00:00Z`, value };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fetchSahkotinPrices slot validation (finding #7131, finding #7116)', () => {
  it('drops mixed malformed slots and returns only the valid ones', async () => {
    const validA = goodSlot(0, 50);
    const validB = goodSlot(5, 42.5);
    stubFetch({
      prices: [
        validA,
        { ...goodSlot(1), date: '' },             // empty date
        { ...goodSlot(2), date: 'not-a-date' },   // unparseable
        { ...goodSlot(3), date: 1704067200000 },  // non-string date
        { ...goodSlot(4), value: NaN },           // non-finite
        { ...goodSlot(4), value: Infinity },
        { ...goodSlot(4), value: '50' },          // non-number value
        validB,
      ],
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await fetchSahkotinPrices(...RANGE);

    expect(result).toEqual([validA, validB]);
  });

  it('logs how many slots were dropped from a mixed chunk', async () => {
    stubFetch({
      prices: [goodSlot(0), { ...goodSlot(1), date: '' }, { ...goodSlot(2), value: NaN }],
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await fetchSahkotinPrices(...RANGE);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Skipped 2 slot(s)'));
  });

  it('all-valid chunk: nothing is skipped and no warning is logged', async () => {
    stubFetch({ prices: [goodSlot(0), goodSlot(1)] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await fetchSahkotinPrices(...RANGE);

    expect(result).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps finite zero and negative values (finding #7617)', async () => {
    // Nord Pool goes negative; a `value > 0` (or `>= 0`) guard would still pass
    // every other sahkotin fixture, all of which use goodSlot(..., 50).
    const zero = goodSlot(0, 0);
    const negative = goodSlot(1, -12.5);
    stubFetch({ prices: [zero, negative, goodSlot(2, 50)] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await fetchSahkotinPrices(...RANGE);

    expect(result).toEqual([zero, negative, goodSlot(2, 50)]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('empty prices array still returns [] (genuine end of history)', async () => {
    stubFetch({ prices: [] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await fetchSahkotinPrices(...RANGE)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('throws when a non-empty prices array has no valid slots', async () => {
    stubFetch({
      prices: [
        { date: '', value: 50 },
        { date: 'garbage', value: 40 },
        { date: '2024-01-01T00:00:00Z', value: NaN },
      ],
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(fetchSahkotinPrices(...RANGE)).rejects.toThrow(/no valid slots/i);
  });
});

describe('backfillPrices malformed chunks (finding #7131, finding #7116)', () => {
  it('mixed invalid slots: upserts the valid ones and keeps walking', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(okJson({
        prices: [goodSlot(0, 50), { ...goodSlot(1), date: '' }, goodSlot(2, 40)],
      }))
      // The next chunk ends at 2024-01-01T00:00Z, so goodSlot(0) would be the
      // exclusive bound and get dropped. This instant is inside that window.
      .mockResolvedValueOnce(okJson({ prices: [{ date: '2023-12-15T12:00:00Z', value: 30 }] }))
      .mockResolvedValueOnce(okJson({ prices: [] }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db, state } = countingDb();

    await backfillPrices(db, { walkBackFrom: GOOD_SLOT_WINDOW_END, maxChunks: 1000, requestDelayMs: 0 });

    // Two non-empty chunks (mixed then valid), then empty → walk did not halt
    // on the dropped rows. countingDb's rowCount is per-insert (not per-slot),
    // so inserts/fetch-count are the walk signal; slot-level drop is asserted
    // on fetchSahkotinPrices and on the capturing mixed-write test below.
    expect(state.inserts).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('mixed chunk writes only the valid slots', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(okJson({
        prices: [goodSlot(0, 50), { ...goodSlot(1), date: '' }, goodSlot(2, 40)],
      }))
      .mockResolvedValueOnce(okJson({ prices: [] }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db, captured } = capturingDb();

    await backfillPrices(db, { walkBackFrom: GOOD_SLOT_WINDOW_END, maxChunks: 1000, requestDelayMs: 0 });

    const rows = captured.rows as Array<{ datetime: string }>;
    expect(rows).toHaveLength(2);
    // Stored as the UTC ISO instant (sahkotinSlotToInsert), not the upstream's `…Z` string.
    expect(rows.map((r) => r.datetime)).toEqual(['2024-01-01T00:00:00.000Z', '2024-01-01T02:00:00.000Z']);
  });

  it('all-invalid chunk aborts loudly instead of stopping as end of history', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(okJson({ prices: [goodSlot(0, 50)] }))
      .mockResolvedValueOnce(okJson({ prices: [{ date: '', value: 1 }, { date: 'nope', value: 2 }] }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db, state } = countingDb();

    await expect(backfillPrices(db, { walkBackFrom: GOOD_SLOT_WINDOW_END, maxChunks: 1000, requestDelayMs: 0 }))
      .rejects.toThrow(/no valid slots/i);
    expect(state.inserts).toBe(1); // the good chunk committed; we did not swallow the next
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('backfillPrices write-path conversion (finding #7132, finding #9575)', () => {
  it('upserts MWh→kWh × VAT values canonicalized to 5 decimals', async () => {
    const mwh = 50;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(okJson({ prices: [goodSlot(0, mwh)] }))
      .mockResolvedValueOnce(okJson({ prices: [] }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { db, captured } = capturingDb();

    await backfillPrices(db, { walkBackFrom: GOOD_SLOT_WINDOW_END, maxChunks: 1000, requestDelayMs: 0 });

    // 2024-01-01 is in the 24% period: 50 €/MWh → 0.05 €/kWh → 0.062 with VAT.
    expect(captured.rows).toEqual([
      {
        datetime: '2024-01-01T00:00:00.000Z',
        priceNoTax: '0.05000',
        priceWithTax: '0.06200',
      },
    ]);
    // Guard the conversion itself: EUR/MWh must not land in the EUR/kWh columns.
    expect(captured.rows[0]).not.toMatchObject({ priceNoTax: mwh.toFixed(5) });
  });

  it("taxes each slot at its own date's VAT rate, not today's (finding #9575)", async () => {
    // Literal expected strings, not re-derived through applyVat, so a wrong
    // rate table cannot pass by agreeing with itself. The half-open filter
    // only upserts slots inside the chunk window, and these eras do not share
    // a 30-day window — each is walked from the hour after its own instant.
    // The two August 2024 slots share one chunk and straddle Helsinki midnight
    // (24% → 25.5%), so one rate for the whole chunk would fail.
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const alone: Array<[string, string]> = [
      ['2025-01-15T10:00:00Z', '0.12550'], // 25.5%
      ['2023-01-15T10:00:00Z', '0.11000'], // temporary 10%
      ['2018-06-15T10:00:00Z', '0.12400'], // 24%
      ['2012-12-31T21:00:00Z', '0.12300'], // 23:00 Helsinki 31 Dec 2012 → 23%
    ];
    for (const [date, priceWithTax] of alone) {
      const walkBackFrom = new Date(new Date(date).getTime() + 60 * 60 * 1000);
      vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(okJson({ prices: [{ date, value: 100 }] }))
        .mockResolvedValueOnce(okJson({ prices: [] })));
      const { db, captured } = capturingDb();

      await backfillPrices(db, { walkBackFrom, maxChunks: 10, requestDelayMs: 0 });

      expect(captured.rows).toEqual([
        { datetime: new Date(date).toISOString(), priceNoTax: '0.10000', priceWithTax },
      ]);
    }

    const boundary = [
      { date: '2024-08-31T20:00:00Z', priceWithTax: '0.12400' }, // 23:00 Helsinki 31 Aug → 24%
      { date: '2024-08-31T22:00:00Z', priceWithTax: '0.12550' }, // 01:00 Helsinki 1 Sep → 25.5%
    ];
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(okJson({
        prices: boundary.map((slot) => ({ date: slot.date, value: 100 })),
      }))
      .mockResolvedValueOnce(okJson({ prices: [] })));
    const { db, captured } = capturingDb();

    await backfillPrices(db, {
      walkBackFrom: new Date('2024-09-01T00:00:00.000Z'),
      maxChunks: 10,
      requestDelayMs: 0,
    });

    expect(captured.rows).toEqual(boundary.map((slot) => ({
      datetime: new Date(slot.date).toISOString(),
      priceNoTax: '0.10000',
      priceWithTax: slot.priceWithTax,
    })));
  });
});
