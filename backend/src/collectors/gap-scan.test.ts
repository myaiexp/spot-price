// Pins the gap-scan window (closed Helsinki days the live collector no longer
// rewrites) and the bounds/rows contract of the missing-quarter query (idea #6453).
import { describe, it, expect } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { gapWindow, findMissingQuarters, GAP_LOOKBACK_DAYS } from './gap-scan.js';
import type { Db } from '../db/connection.js';

function makeExecuteDb(rows: Array<{ slot: string }>) {
  const queries: SQL[] = [];
  const db = {
    execute: async (query: SQL) => {
      queries.push(query);
      return { rows };
    },
  } as unknown as Db;
  return { db, queries };
}

describe('gapWindow', () => {
  it('spans the 7 closed Helsinki days before today, ending at Helsinki today 00:00', () => {
    expect(GAP_LOOKBACK_DAYS).toBe(7);
    const w = gapWindow('2026-11-28');
    expect(w.start.toISOString()).toBe('2026-11-20T22:00:00.000Z');
    expect(w.end.toISOString()).toBe('2026-11-27T22:00:00.000Z');
  });

  it('uses each bound’s own Helsinki offset across the fall-back day', () => {
    // 2026-10-25 is the EEST→EET change: the start is +03:00, the end +02:00.
    const w = gapWindow('2026-10-28');
    expect(w.start.toISOString()).toBe('2026-10-20T21:00:00.000Z');
    expect(w.end.toISOString()).toBe('2026-10-27T22:00:00.000Z');
  });
});

describe('findMissingQuarters', () => {
  it('binds the window as [start, end) and returns the slot strings in order', async () => {
    const { db, queries } = makeExecuteDb([
      { slot: '2026-11-25T10:15:00.000Z' },
      { slot: '2026-11-25T10:30:00.000Z' },
    ]);
    const window = { start: new Date('2026-11-20T22:00:00Z'), end: new Date('2026-11-27T22:00:00Z') };

    const missing = await findMissingQuarters(db, window);

    expect(missing).toEqual(['2026-11-25T10:15:00.000Z', '2026-11-25T10:30:00.000Z']);
    expect(queries).toHaveLength(1);
    const { sql, params } = new PgDialect().sqlToQuery(queries[0]);
    expect(params).toEqual(['2026-11-20T22:00:00.000Z', '2026-11-27T22:00:00.000Z']);
    // The last generated slot is end − 15 min, so the exclusive end is never scanned.
    expect(sql).toMatch(/generate_series\(\s*\$1::timestamptz,\s*\$2::timestamptz - interval '15 minutes'/);
    expect(sql).toContain('NOT EXISTS');
  });
});
