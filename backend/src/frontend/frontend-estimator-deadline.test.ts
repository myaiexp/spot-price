// Tests for the estimator's "ready by" deadline bound
// (../../../frontend/js/estimator-calc.js): findDeadlineSlotIndex resolves a
// deadline to the first slot that ENDS after it (finding #13897), with
// next-day rollover, DST, 23:59 as end of day, and the unpublished-tomorrow
// check built on it.

import { describe, it, expect } from 'vitest';
import {
  findDeadlineSlotIndex,
  findOptimalWindow,
  isDeadlineDayUnavailable,
} from '../../../frontend/js/estimator-calc.js';
import { exclusiveEndMs } from '../../../frontend/js/slot-time.js';
import { slot, stepSlots } from '../test-support/rows.js';

// Summer (EEST, UTC+3) Helsinki wall-clock instant on 2026-07-<day>.
function eestIso(day: number, hour: number, minute: number) {
  return new Date(Date.UTC(2026, 6, day, hour, minute) - 3 * 60 * 60 * 1000).toISOString();
}

// 15-min slots from Helsinki 2026-07-<day> HH:MM.
const quartersFrom = (day: number, hour: number, minute: number, prices: number[]) =>
  stepSlots(eestIso(day, hour, minute), prices);

// Index of HH:MM in a grid that starts at 00:00 on its first day.
const q = (hour: number, minute: number, dayOffset = 0) => dayOffset * 96 + hour * 4 + minute / 15;

describe('findDeadlineSlotIndex', () => {
  // 15-min slots across two Helsinki days: 2026-07-18 00:00 → 07-19 23:45.
  const twoDays = quartersFrom(18, 0, 0, Array(192).fill(1));

  it('bounds a quarter-hour deadline at the slot starting then', () => {
    expect(findDeadlineSlotIndex(twoDays, 7 * 60)).toBe(q(7, 0));
    expect(findDeadlineSlotIndex(twoDays, 7 * 60 + 30)).toBe(q(7, 30));
  });

  it('excludes the slot that contains an off-grid deadline (finding #13897)', () => {
    // 07:20: the 07:15 slot ends 07:30, after the deadline, so it is the bound.
    expect(findDeadlineSlotIndex(twoDays, 7 * 60 + 20)).toBe(q(7, 15));
    // 07:14: the 07:00 slot already runs past it.
    expect(findDeadlineSlotIndex(twoDays, 7 * 60 + 14)).toBe(q(7, 0));
  });

  it('rolls a deadline at/before the first slot to the next day', () => {
    const evening = twoDays.slice(q(22, 0)); // starts 22:00 today
    expect(findDeadlineSlotIndex(evening, 7 * 60)).toBe(q(7, 0, 1) - q(22, 0));
  });

  it('returns null when every slot ends by the deadline', () => {
    const tonight = quartersFrom(18, 22, 0, Array(8).fill(1)); // 22:00–23:45
    expect(findDeadlineSlotIndex(tonight, 7 * 60)).toBeNull(); // rolls to tomorrow 07:00
  });

  it('reads 23:59 as end of day: all of today, none of tomorrow (finding #9574)', () => {
    // <input type="time"> cannot say 24:00; a strict 23:59 would drop the
    // 23:45 slot from every same-day search.
    expect(findDeadlineSlotIndex(twoDays, 23 * 60 + 59)).toBe(q(0, 0, 1));
    expect(findDeadlineSlotIndex(twoDays, 23 * 60 + 58)).toBe(q(23, 45));
    expect(findDeadlineSlotIndex(twoDays, 23 * 60 + 45)).toBe(q(23, 45));
    expect(findDeadlineSlotIndex(twoDays, 23 * 60 + 30)).toBe(q(23, 30));
  });

  it('returns null for 23:59 when tomorrow is absent', () => {
    expect(findDeadlineSlotIndex(twoDays.slice(0, 96), 23 * 60 + 59)).toBeNull();
  });

  it('bounds a deadline inside the skipped spring-forward hour at 04:00', () => {
    // 2026-03-29 jumps 02:45 EET → 04:00 EEST. 03:30 never occurs, so the
    // bound is the 04:00 slot (01:00Z), not 04:30 (01:30Z).
    const slots = stepSlots('2026-03-29T00:00:00.000Z', Array(8).fill(1));
    const idx = findDeadlineSlotIndex(slots, 3 * 60 + 30);
    expect(slots[idx!].datetime).toBe('2026-03-29T01:00:00.000Z');
  });

  it('picks the first fall-back 03:30, not the repeated hour', () => {
    // 2026-10-25 repeats 03:00–03:59. The earlier 03:30 is 00:30Z; the later
    // one is 01:30Z. Slots start at 02:00 EEST (23:00Z the day before).
    const slots = stepSlots('2026-10-24T23:00:00.000Z', Array(14).fill(1));
    const idx = findDeadlineSlotIndex(slots, 3 * 60 + 30);
    expect(slots[idx!].datetime).toBe('2026-10-25T00:30:00.000Z');
  });
});

describe('findOptimalWindow with an off-grid deadline (finding #13897)', () => {
  it('never recommends a window that finishes after the deadline', () => {
    // 00:00–07:45, cheapest hour 06:30–07:30. A 07:20 deadline rules it out.
    const prices = Array(32).fill(10);
    prices.splice(q(6, 30), 4, 1, 1, 1, 1);
    const slots = quartersFrom(18, 0, 0, prices);
    const deadlineMs = Date.parse(eestIso(18, 7, 20));

    const r = findOptimalWindow(slots, 1, 1, 7 * 60 + 20)!;
    expect(exclusiveEndMs(slots, r.best.endExclusive)).toBeLessThanOrEqual(deadlineMs);
    expect(exclusiveEndMs(slots, r.worst.endExclusive)).toBeLessThanOrEqual(deadlineMs);
    // Best is 06:15–07:15: three of the four 1 c slots plus one 10 c.
    expect(r.best).toMatchObject({ startIndex: q(6, 15), endExclusive: q(7, 15) });
  });
});

describe('isDeadlineDayUnavailable', () => {
  // Only-today evening slots — a morning deadline rolls to tomorrow, which isn't here.
  const todayOnlyEvening = quartersFrom(18, 20, 0, Array(16).fill(1)); // 20:00–23:45
  const twoDays = quartersFrom(18, 0, 0, Array(192).fill(1));

  it('is true when a rolled next-day deadline has no matching slots', () => {
    expect(isDeadlineDayUnavailable(todayOnlyEvening, 7 * 60)).toBe(true);
  });

  it('is false when tomorrow covers the rolled deadline', () => {
    expect(isDeadlineDayUnavailable(twoDays.slice(q(22, 0)), 7 * 60)).toBe(false);
  });

  it('is false for a same-day deadline even if past available data', () => {
    // Deadline 23:00 is still "today" relative to 20:00 start; missing coverage
    // is a different miss — not the "tomorrow unpublished" case.
    expect(isDeadlineDayUnavailable(todayOnlyEvening.slice(0, 2), 23 * 60)).toBe(false);
  });

  it('is false with no deadline', () => {
    expect(isDeadlineDayUnavailable(todayOnlyEvening, null)).toBe(false);
  });

  it('is false for a same-day 23:59 deadline on the day’s last slot', () => {
    expect(isDeadlineDayUnavailable([slot(eestIso(18, 23, 45))], 23 * 60 + 59)).toBe(false);
  });
});
