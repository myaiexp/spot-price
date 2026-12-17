// Historical backfill from sahkotin.fi: 15-min since Oct 2025, hourly before (EUR/MWh → EUR/kWh × dated VAT).
import { fetchUpstreamJson } from '../utils/http.js';
import { mwhToKwh, applyVat } from '../utils/price-conversion.js';
import { getHelsinkiToday, getHelsinkiDateRange } from '../utils/helsinki-time.js';
import { filterValidSlots } from './slot-filter.js';
import { upsertPrices, makePriceInsert, type PriceInsert } from './upsert.js';
import type { Db } from '../db/connection.js';

const SAHKOTIN_PRICES_URL = 'https://sahkotin.fi/prices';
const SAHKOTIN_SOURCE = 'sahkotin.fi';

/**
 * Pause between consecutive sahkotin.fi backfill requests. This is a courtesy
 * rate-limit, not a correctness requirement: a full backfill (Dec 2012 → today,
 * ~30-day chunks) fires ~160 sequential requests at one a second, which keeps us
 * a well-behaved client of a free third-party API. Lowering it would speed up
 * large backfills but risks hammering / getting throttled by the upstream, so
 * keep it conservative — the backfill is a rare, offline, one-shot job.
 */
const BACKFILL_REQUEST_DELAY_MS = 1000;

/** Width of each backfill fetch window, in days. The loop walks backwards one of
 * these at a time from `end` until sahkotin.fi runs out of history (Dec 2012). */
const BACKFILL_CHUNK_DAYS = 30;

/**
 * First instant of the Nordic day-ahead market's 15-min resolution: CET
 * midnight of delivery day 2025-10-01. From here sahkotin.fi's `?quarter`
 * series has four distinct prices per hour and its hourly series is their
 * average. Before it, `?quarter` repeats each hourly price four times, so the
 * history walk asks for quarters only on or after this instant.
 */
export const QUARTER_RESOLUTION_START = new Date('2025-09-30T22:00:00.000Z');

// Floor date the cap is sized from — see backfillMaxChunks.
const BACKFILL_EPOCH_FLOOR_MS = Date.UTC(2010, 0, 1);

// Headroom multiplier on the floor-derived count — see backfillMaxChunks.
const BACKFILL_MAX_CHUNKS_SAFETY_FACTOR = 2;

/**
 * Upper bound on backfill chunk iterations for a run ending at `end`. This is a
 * safety valve against a misbehaving upstream that returns non-empty (e.g.
 * looping) data forever — NOT a functional limit. A legitimate backfill stops
 * naturally when sahkotin.fi returns an empty chunk past the start of recorded
 * history (Dec 2012); today that's ~165 chunks. We size the cap from a floor
 * date set well before Dec 2012 (BACKFILL_EPOCH_FLOOR_MS) and double it
 * (BACKFILL_MAX_CHUNKS_SAFETY_FACTOR), so it always sits far above any real run
 * (~400 today) and the headroom only widens as time passes — both the real
 * count and the cap grow from "today", but the floor sits years earlier.
 */
export function backfillMaxChunks(end: Date): number {
  const chunkMs = BACKFILL_CHUNK_DAYS * 24 * 60 * 60 * 1000;
  const chunksToFloor = Math.ceil((end.getTime() - BACKFILL_EPOCH_FLOOR_MS) / chunkMs);
  return chunksToFloor * BACKFILL_MAX_CHUNKS_SAFETY_FACTOR;
}

export interface SahkotinSlot {
  date: string;   // ISO 8601
  value: number;  // EUR/MWh, no tax
}

/**
 * The one conversion from a sahkotin.fi slot to a price row, shared by the
 * history backfill and the gap repair: EUR/MWh → EUR/kWh, plus the VAT in force
 * on the slot's own instant (sahkotin.fi has no tax, and history spans
 * 23%/24%/10%/25.5%). The datetime is rewritten as the UTC ISO instant, so a
 * `Z` and an offset-form upstream date produce the same row.
 */
export function sahkotinSlotToInsert(slot: SahkotinSlot): PriceInsert {
  const at = new Date(slot.date);
  const noTax = mwhToKwh(slot.value);
  return makePriceInsert(at.toISOString(), noTax, applyVat(noTax, at));
}

/**
 * Runtime type guard for sahkotin.fi slots. `date` is the `prices` primary key,
 * so it must be a non-empty string that parses to a real instant — an empty or
 * unparseable date would make Postgres reject the whole chunk insert. `value`
 * must be a finite number so NaN/Infinity cannot reach NUMERIC columns.
 */
function isValidSahkotinSlot(slot: unknown): slot is SahkotinSlot {
  if (typeof slot !== 'object' || slot === null) return false;
  const s = slot as Record<string, unknown>;
  return (
    typeof s.date === 'string' &&
    s.date.length > 0 &&
    !Number.isNaN(new Date(s.date).getTime()) &&
    typeof s.value === 'number' &&
    Number.isFinite(s.value)
  );
}

/**
 * Slots whose instant lies in [start, end). The request asks sahkotin.fi for
 * that half-open window, but the response is not checked. A slot at exactly
 * `end` — an inclusive upstream end — would overwrite the live collector's
 * row on the first chunk (Helsinki today 00:00). Instants, not strings, so
 * `+03:00` and `Z` forms of the same moment compare equal.
 */
function slotsInHalfOpenWindow(slots: SahkotinSlot[], start: Date, end: Date): SahkotinSlot[] {
  const startMs = start.getTime();
  const endMs = end.getTime();
  return slots.filter((slot) => {
    const t = new Date(slot.date).getTime();
    return t >= startMs && t < endMs;
  });
}

/**
 * `quarter: true` asks for the 15-min series (`&quarter`): the gap repair and
 * the history walk after QUARTER_RESOLUTION_START use it. Without it sahkotin.fi
 * returns hourly values, which the walk stores for older history.
 */
export async function fetchSahkotinPrices(
  start: string,
  end: string,
  opts: { quarter?: boolean } = {},
): Promise<SahkotinSlot[]> {
  const range = `start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`;
  const url = `${SAHKOTIN_PRICES_URL}?${opts.quarter ? 'quarter&' : ''}${range}`;
  const raw = await fetchUpstreamJson(url, SAHKOTIN_SOURCE);
  // `prices: []` is the only end-of-history signal backfillPrices accepts. Any
  // other shape (an error object, a bare array, a renamed key) is an upstream
  // change; returning [] for it would end the walk with exit 0 (finding #13900).
  const prices = (typeof raw === 'object' && raw !== null && !Array.isArray(raw))
    ? (raw as Record<string, unknown>).prices
    : undefined;
  if (!Array.isArray(prices)) {
    throw new Error(`${SAHKOTIN_SOURCE} returned a payload without a prices array`);
  }

  const valid = filterValidSlots(prices, isValidSahkotinSlot, SAHKOTIN_SOURCE);
  // A non-empty prices array that filters to nothing is malformed upstream
  // data, not end of history. Returning [] here would make backfillPrices
  // stop the walk and silently truncate everything older than this chunk.
  if (prices.length > 0 && valid.length === 0) {
    throw new Error(
      `${SAHKOTIN_SOURCE} returned ${prices.length} price slot(s) but no valid slots — ` +
        `aborting rather than treating this as end of history`,
    );
  }
  return valid;
}

/**
 * Backfill historical data from sahkotin.fi, walking backwards in 30-day chunks
 * until the upstream runs out of history.
 *
 * `opts` exists to give callers/tests a seam over the three values that otherwise
 * depend on wall-clock / upstream timing:
 *   - `walkBackFrom`  the EXCLUSIVE upper bound to begin walking back from
 *                     (defaults to Helsinki local midnight of the current Helsinki
 *                     day). Pass an earlier instant to resume an interrupted
 *                     backfill instead of re-walking the whole history every run.
 *   - `maxChunks`     the runaway safety cap (defaults to backfillMaxChunks(end)).
 *   - `requestDelayMs` the inter-request pause (defaults to the production value).
 * All default to the production values, so a plain `backfillPrices(db)` behaves
 * exactly as before.
 */
export async function backfillPrices(
  db: Db,
  opts: { maxChunks?: number; requestDelayMs?: number; walkBackFrom?: Date } = {},
): Promise<{ totalUpserted: number }> {
  let totalUpserted = 0;
  const chunkDays = BACKFILL_CHUNK_DAYS;
  const requestDelayMs = opts.requestDelayMs ?? BACKFILL_REQUEST_DELAY_MS;

  // `end` is the EXCLUSIVE upper bound of the fetch window; the walk moves
  // backwards from here. It defaults to Helsinki local midnight of the current
  // Helsinki day — so the most recent slot kept is Helsinki yesterday's last
  // hour, and Helsinki today/tomorrow stay owned by the live collectPrices job
  // (spot-hinta.fi TodayAndDayForward, every 15 min). UTC midnight would be
  // 02:00/03:00 Helsinki and would overwrite early-today hour-start rows with
  // sahkotin hourly values while :15/:30/:45 quarters remain (mixed granularity).
  // The URL is not the enforcement: slots outside [start, end) are dropped
  // before upsert, so an inclusive upstream `end` cannot write the bound.
  // Do NOT subtract a day — the bound is a precise instant, not a date, so doing
  // so would drop most of yesterday's data. Callers may pass `walkBackFrom` to
  // resume from an earlier boundary; we clone it so the reassignment below never
  // mutates the caller's Date.
  const defaultEnd = getHelsinkiDateRange(getHelsinkiToday()).start;
  let end = opts.walkBackFrom ? new Date(opts.walkBackFrom.getTime()) : defaultEnd;

  let chunkIndex = 0;

  // Runaway guard — see backfillMaxChunks.
  const maxChunks = opts.maxChunks ?? backfillMaxChunks(end);

  while (true) {
    if (chunkIndex >= maxChunks) {
      throw new Error(
        `backfillPrices aborted: hit the ${maxChunks}-chunk safety cap without an empty ` +
        `upstream response — upstream is returning unexpected/looping data.`,
      );
    }

    // A chunk ending after the 15-min go-live fetches the quarter series and
    // starts no earlier than the go-live, so the next chunk ends exactly there
    // and is hourly. Hourly values after the go-live are averages; upserting
    // them would overwrite 15-min hour-start rows and leave :15/:30/:45 as-is.
    const quarter = end.getTime() > QUARTER_RESOLUTION_START.getTime();
    const fullChunkStartMs = end.getTime() - chunkDays * 24 * 60 * 60 * 1000;
    const start = new Date(
      quarter ? Math.max(fullChunkStartMs, QUARTER_RESOLUTION_START.getTime()) : fullChunkStartMs,
    );

    console.log(
      `Chunk ${chunkIndex + 1}: ${start.toISOString()} → ${end.toISOString()} (${quarter ? '15-min' : 'hourly'})`,
    );

    const slots = await fetchSahkotinPrices(start.toISOString(), end.toISOString(), { quarter });

    // Empty `prices` is end of history. Valid slots that all fall outside
    // [start, end) are not: stopping would truncate everything older than
    // this chunk when the upstream's only extra row is the exclusive bound.
    if (slots.length === 0) {
      console.log('No more data available, stopping.');
      break;
    }

    const inWindow = slotsInHalfOpenWindow(slots, start, end);
    const dropped = slots.length - inWindow.length;
    if (dropped > 0) {
      console.warn(
        `Dropped ${dropped} sahkotin.fi slot(s) outside [${start.toISOString()}, ${end.toISOString()})`,
      );
    }

    if (inWindow.length > 0) {
      const result = await upsertPrices(db, inWindow.map(sahkotinSlotToInsert));

      const upserted = result.rowCount ?? 0;
      totalUpserted += upserted;
      console.log(`  Upserted ${upserted} rows (total: ${totalUpserted})`);
    }

    // Next chunk's exclusive end is this chunk's start. Shifting it further
    // back leaves a gap at every 30-day boundary.
    end = start;
    chunkIndex++;

    // Be polite to the upstream API between requests (see constant).
    await new Promise((resolve) => setTimeout(resolve, requestDelayMs));
  }

  return { totalUpserted };
}
