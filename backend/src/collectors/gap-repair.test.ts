// Pins the gap repair (idea #6453): missing quarter-hours in closed Helsinki days
// are filled from sahkotin.fi's 15-min series, only the missing slots are written,
// and whatever sahkotin cannot supply is reported back as unfilled.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { repairRecentGaps } from './gap-repair.js';
import { gapWindow } from './gap-scan.js';
import type { Db } from '../db/connection.js';
import { makeCapturingInsertDb } from '../test-support/fake-db.js';
import { stubFetch } from '../test-support/fetch-stub.js';
import { firstCall } from '../test-support/mock-calls.js';

const WINDOW = { start: new Date('2026-11-20T22:00:00Z'), end: new Date('2026-11-27T22:00:00Z') };

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('repairRecentGaps', () => {
  it('does not call sahkotin or write when nothing is missing', async () => {
    const fetchMock = stubFetch({ prices: [] });
    const { db, captured } = makeCapturingInsertDb();

    const result = await repairRecentGaps(db, { window: WINDOW, findMissing: async () => [] });

    expect(result).toEqual({ missing: 0, filled: 0, unfilled: [] });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(captured.rows).toEqual([]);
  });

  it('fetches the quarter series over [first, last + 15 min) and writes only the missing slots', async () => {
    const fetchMock = stubFetch({
      prices: [
        { date: '2026-11-25T10:00:00.000Z', value: 100 }, // present in DB — must not be rewritten
        { date: '2026-11-25T10:15:00.000Z', value: 110.69 },
        { date: '2026-11-25T10:30:00.000Z', value: 88.11 },
        { date: '2026-11-25T10:45:00.000Z', value: 90 }, // present in DB
        { date: '2026-11-25T11:00:00.000Z', value: 63.73 },
      ],
    });
    const { db, captured } = makeCapturingInsertDb();
    const missing = ['2026-11-25T10:15:00.000Z', '2026-11-25T10:30:00.000Z', '2026-11-25T11:00:00.000Z'];

    const result = await repairRecentGaps(db, { window: WINDOW, findMissing: async () => missing });

    const url = new URL(firstCall(fetchMock)[0]);
    expect(url.origin + url.pathname).toBe('https://sahkotin.fi/prices');
    expect(url.searchParams.has('quarter')).toBe(true);
    expect(url.searchParams.get('start')).toBe('2026-11-25T10:15:00.000Z');
    expect(url.searchParams.get('end')).toBe('2026-11-25T11:15:00.000Z');
    // EUR/MWh → EUR/kWh, VAT 25.5% on the slot's own date — the values the live row would hold.
    expect(captured.rows).toEqual([
      { datetime: '2026-11-25T10:15:00.000Z', priceNoTax: '0.11069', priceWithTax: '0.13892' },
      { datetime: '2026-11-25T10:30:00.000Z', priceNoTax: '0.08811', priceWithTax: '0.11058' },
      { datetime: '2026-11-25T11:00:00.000Z', priceNoTax: '0.06373', priceWithTax: '0.07998' },
    ]);
    expect(result).toEqual({ missing: 3, filled: 3, unfilled: [] });
  });

  it('reports the slots sahkotin did not return as unfilled', async () => {
    stubFetch({ prices: [{ date: '2026-11-25T10:15:00+00:00', value: 50 }] });
    const { db, captured } = makeCapturingInsertDb();
    const missing = ['2026-11-25T10:15:00.000Z', '2026-11-25T10:30:00.000Z'];

    const result = await repairRecentGaps(db, { window: WINDOW, findMissing: async () => missing });

    // An offset-form upstream date still matches the missing instant.
    expect(captured.rows).toEqual([
      { datetime: '2026-11-25T10:15:00.000Z', priceNoTax: '0.05000', priceWithTax: '0.06275' },
    ]);
    expect(result).toEqual({ missing: 2, filled: 1, unfilled: ['2026-11-25T10:30:00.000Z'] });
  });

  it('writes nothing and reports every slot unfilled when sahkotin returns no prices', async () => {
    stubFetch({ prices: [] });
    const { db, captured } = makeCapturingInsertDb();
    const missing = ['2026-11-25T10:15:00.000Z'];

    const result = await repairRecentGaps(db, { window: WINDOW, findMissing: async () => missing });

    expect(captured.rows).toEqual([]);
    expect(result).toEqual({ missing: 1, filled: 0, unfilled: missing });
  });

  it('defaults to scanning the 7 closed Helsinki days before today via findMissingQuarters', async () => {
    const fetchMock = stubFetch({ prices: [] });
    const queries: SQL[] = [];
    const db = {
      execute: async (query: SQL) => {
        queries.push(query);
        return { rows: [] };
      },
    } as unknown as Db;

    const result = await repairRecentGaps(db);

    expect(result).toEqual({ missing: 0, filled: 0, unfilled: [] });
    expect(fetchMock).not.toHaveBeenCalled();
    const { params } = new PgDialect().sqlToQuery(queries[0]);
    const window = gapWindow();
    expect(params).toEqual([window.start.toISOString(), window.end.toISOString()]);
  });

  it('writes a slot once when sahkotin repeats the same instant in two forms', async () => {
    stubFetch({
      prices: [
        { date: '2026-11-25T10:15:00.000Z', value: 50 },
        { date: '2026-11-25T12:15:00+02:00', value: 51 },
      ],
    });
    const { db, captured } = makeCapturingInsertDb();

    const result = await repairRecentGaps(db, {
      window: WINDOW,
      findMissing: async () => ['2026-11-25T10:15:00.000Z'],
    });

    expect(captured.rows).toHaveLength(1);
    expect(result.filled).toBe(1);
  });
});
