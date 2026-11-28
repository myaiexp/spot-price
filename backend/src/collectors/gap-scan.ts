// Finds missing quarter-hours in the recent closed Helsinki days.
import { sql } from 'drizzle-orm';
import type { Db } from '../db/connection.js';
import { getHelsinkiDateRange, getHelsinkiToday, shiftDate } from '../utils/helsinki-time.js';

/**
 * How many closed Helsinki days the scan covers. A failed live run is rewritten
 * by the next successful one while its quarter is still inside spot-hinta's
 * today+tomorrow window; once the day closes, nothing rewrites it. Seven days
 * keeps a gap that sahkotin.fi cannot fill failing the unit for a week, long
 * enough to be seen, and bounds the scan at 672 generated slots per run. Every
 * day in it is in the 15-min era — older history is hourly by design and would
 * read as 3-in-4 missing.
 */
export const GAP_LOOKBACK_DAYS = 7;

export interface GapWindow {
  start: Date;
  end: Date;
}

/**
 * [Helsinki midnight GAP_LOOKBACK_DAYS ago, Helsinki today 00:00). The end is the
 * same bound the sahkotin backfill stops at: Helsinki today belongs to the live
 * collector.
 */
export function gapWindow(today: string = getHelsinkiToday()): GapWindow {
  return {
    start: getHelsinkiDateRange(shiftDate(today, -GAP_LOOKBACK_DAYS)).start,
    end: getHelsinkiDateRange(today).start,
  };
}

/**
 * Every 15-min instant in [start, end) with no `prices` row, as UTC ISO strings in
 * ascending order. The series steps UTC instants, so the 23h and 25h DST days come
 * out with 92 and 100 slots without special-casing.
 */
export async function findMissingQuarters(db: Db, window: GapWindow): Promise<string[]> {
  const result = await db.execute(sql`
    SELECT to_char(slot AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS slot
    FROM generate_series(
      ${window.start.toISOString()}::timestamptz,
      ${window.end.toISOString()}::timestamptz - interval '15 minutes',
      interval '15 minutes'
    ) AS slot
    WHERE NOT EXISTS (SELECT 1 FROM prices p WHERE p.datetime = slot)
    ORDER BY slot
  `);
  return (result.rows as Array<{ slot: string }>).map((row) => row.slot);
}
