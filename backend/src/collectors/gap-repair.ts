// Fills missing recent quarter-hours from sahkotin.fi, reports the rest.
import type { Db } from '../db/connection.js';
import { mwhToKwh, applyVat } from '../utils/price-conversion.js';
import { fetchSahkotinPrices } from './sahkotin.js';
import { findMissingQuarters, gapWindow, type GapWindow } from './gap-scan.js';
import { makePriceInsert, upsertPrices, type PriceInsert } from './upsert.js';

const QUARTER_MS = 15 * 60 * 1000;

export interface GapRepairResult {
  /** Quarter-hours the scan found with no row. */
  missing: number;
  /** How many of those were written from sahkotin.fi. */
  filled: number;
  /** Missing instants sahkotin.fi did not return, ascending UTC ISO. */
  unfilled: string[];
}

export interface GapRepairDeps {
  window?: GapWindow;
  findMissing?: (db: Db, window: GapWindow) => Promise<string[]>;
}

/**
 * Scan the recent closed days for missing quarter-hours and write the ones
 * sahkotin.fi has. One request covers [first missing, last missing + 15 min) —
 * at most the 7-day window. Only missing instants are written: rows the live
 * collector stored stay as spot-hinta.fi sent them. sahkotin.fi has no tax, so
 * VAT is the dated rate on each slot, as in the history backfill; for current
 * rows that matches spot-hinta's PriceWithTax to the stored 5 decimals.
 * A fetch error is rethrown — the caller fails the run.
 */
export async function repairRecentGaps(db: Db, deps: GapRepairDeps = {}): Promise<GapRepairResult> {
  const window = deps.window ?? gapWindow();
  const findMissing = deps.findMissing ?? findMissingQuarters;
  const missing = await findMissing(db, window);
  if (missing.length === 0) return { missing: 0, filled: 0, unfilled: [] };

  const first = missing[0];
  const last = missing[missing.length - 1];
  console.warn(`Gap scan: ${missing.length} quarter-hour(s) missing between ${first} and ${last}`);

  const fetchEnd = new Date(Date.parse(last) + QUARTER_MS).toISOString();
  const slots = await fetchSahkotinPrices(first, fetchEnd, { quarter: true });

  // Match by instant, not string: sahkotin may send `Z` or an offset form.
  const missingMs = new Set(missing.map((iso) => Date.parse(iso)));
  const values = new Map<number, PriceInsert>();
  for (const slot of slots) {
    const ms = Date.parse(slot.date);
    if (!missingMs.has(ms) || values.has(ms)) continue;
    const at = new Date(ms);
    const noTax = mwhToKwh(slot.value);
    values.set(ms, makePriceInsert(at.toISOString(), noTax, applyVat(noTax, at)));
  }

  if (values.size > 0) await upsertPrices(db, [...values.values()]);

  return {
    missing: missing.length,
    filled: values.size,
    unfilled: missing.filter((iso) => !values.has(Date.parse(iso))),
  };
}
