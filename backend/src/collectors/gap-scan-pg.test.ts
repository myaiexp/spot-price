// Runs findMissingQuarters on a real Postgres engine (PGlite) across both DST days (finding #13898).
// gap-scan.test.ts checks the SQL text and the bound parameters against a fake;
// this file checks what Postgres does with them: the generate_series upper bound,
// the `AT TIME ZONE 'UTC'` + to_char output format, and NOT EXISTS equality on
// timestamptz, under a UTC and a Helsinki session time zone.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { findMissingQuarters, gapWindow, type GapWindow } from './gap-scan.js';
import { makePriceInsert, upsertPrices } from './upsert.js';
import { createPgTestDb, type PgTestDb } from '../test-support/pg-db.js';

const QUARTER_MS = 15 * 60 * 1000;

function quartersIn(window: GapWindow): string[] {
  const out: string[] = [];
  for (let t = window.start.getTime(); t < window.end.getTime(); t += QUARTER_MS) {
    out.push(new Date(t).toISOString());
  }
  return out;
}

async function seed(pg: PgTestDb, datetimes: string[]): Promise<void> {
  await upsertPrices(pg.db, datetimes.map((d) => makePriceInsert(d, 0.05, 0.06)));
}

// gapWindow('2026-10-28') covers 2026-10-21..27, including the 25h fall-back day
// (25 Oct, EEST→EET); gapWindow('2026-04-01') covers 2026-03-25..31, including
// the 23h spring-forward day (29 Mar, EET→EEST).
const FALL_BACK = { today: '2026-10-28', slots: 6 * 96 + 100 };
const SPRING_FORWARD = { today: '2026-04-01', slots: 6 * 96 + 92 };

let pg: PgTestDb;

beforeAll(async () => {
  pg = await createPgTestDb();
});

afterAll(async () => {
  await pg.close();
});

describe.each(['UTC', 'Europe/Helsinki'])('findMissingQuarters on Postgres (session TimeZone %s)', (zone) => {
  beforeEach(async () => {
    await pg.reset();
    await pg.setTimeZone(zone);
  });

  it.each([
    ['fall-back', FALL_BACK],
    ['spring-forward', SPRING_FORWARD],
  ])('on an empty table returns every quarter of the %s window, start included and end excluded', async (_, day) => {
    const window = gapWindow(day.today);

    const missing = await findMissingQuarters(pg.db, window);

    expect(missing).toHaveLength(day.slots);
    expect(missing).toEqual(quartersIn(window));
    expect(missing[0]).toBe(window.start.toISOString());
    expect(missing.at(-1)).toBe(new Date(window.end.getTime() - QUARTER_MS).toISOString());
  });

  it('returns exactly the deleted quarters, including both repeated 03:xx hours of the fall-back day', async () => {
    const window = gapWindow(FALL_BACK.today);
    const deleted = [
      window.start.toISOString(), // first slot of the window
      '2026-10-25T00:15:00.000Z', // 03:15 EEST — first pass through 03:xx
      '2026-10-25T01:15:00.000Z', // 03:15 EET — second pass, same wall clock
      '2026-10-25T01:45:00.000Z',
      new Date(window.end.getTime() - QUARTER_MS).toISOString(), // last slot of the window
    ];
    const present = quartersIn(window).filter((iso) => !deleted.includes(iso));
    // Rows just outside the window must not change the result either way.
    const outside = [
      new Date(window.start.getTime() - QUARTER_MS).toISOString(),
      window.end.toISOString(),
    ];
    await seed(pg, [...present, ...outside]);

    expect(await findMissingQuarters(pg.db, window)).toEqual(deleted);
  });

  it('returns exactly the deleted quarters around the skipped spring-forward hour', async () => {
    const window = gapWindow(SPRING_FORWARD.today);
    // 29 Mar 03:00–03:59 Helsinki does not exist: 02:45 EET is 00:45Z and the
    // next quarter, 04:00 EEST, is 01:00Z.
    const deleted = ['2026-03-29T00:45:00.000Z', '2026-03-29T01:00:00.000Z'];
    await seed(pg, quartersIn(window).filter((iso) => !deleted.includes(iso)));

    expect(await findMissingQuarters(pg.db, window)).toEqual(deleted);
  });

  it('matches stored rows by instant, whatever offset form the datetime was written in', async () => {
    const window = gapWindow(FALL_BACK.today);
    const all = quartersIn(window);
    // 2026-10-22T13:00+03:00 is 10:00Z: written in offset form, it is the same row.
    const offsetForm = '2026-10-22T13:00:00+03:00';
    await seed(pg, [...all.filter((iso) => iso !== '2026-10-22T10:00:00.000Z'), offsetForm]);

    expect(await findMissingQuarters(pg.db, window)).toEqual([]);
  });
});
