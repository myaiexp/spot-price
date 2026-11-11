// Tests for the frontend's pure price algorithms (../../../frontend/js/calc.js):
// window sums, cheapest block, next-cheap window and peak-block gap bridging.
// Wall-clock ghost alignment: frontend-calc-align.test.ts. emaAggregate bucketing: frontend-ema.test.ts.

import { describe, it, expect } from 'vitest';
import {
  windowSums,
  priceThreshold,
  findCheapestBlock,
  findNextCheapWindow,
  findPeakBlock,
} from '../../../frontend/js/calc.js';
import { stepSlots } from '../test-support/rows.js';

// Real 15-min datetimes. `2026-07-18T00:${i}` was not a timestamp (`00:1`), so a
// calc that reads datetime got NaN from these fixtures (finding #12151).
const fromPrices = (prices: number[]) => stepSlots('2026-07-18T00:00:00.000Z', prices);

describe('windowSums', () => {
  it('computes per-start sliding-window sums', () => {
    expect(windowSums(fromPrices([1, 2, 3, 4]), 2)).toEqual([3, 5, 7]);
  });
  it('honours an exclusive endExclusive bound', () => {
    expect(windowSums(fromPrices([1, 2, 3, 4]), 2, 3)).toEqual([3, 5]);
  });
  it('returns [] when the window does not fit', () => {
    expect(windowSums(fromPrices([1, 2]), 3)).toEqual([]);
  });
});

describe('priceThreshold', () => {
  it('returns the sorted value at the fractional index', () => {
    expect(priceThreshold(fromPrices([3, 1, 2]), 0.5)).toBe(2);
  });
});

describe('findCheapestBlock', () => {
  it('finds the minimum-sum block and its average', () => {
    const r = findCheapestBlock(fromPrices([5, 5, 1, 1, 5, 5]), 2);
    // endExclusive is one past the last included slot (audit #5565).
    expect(r).toEqual({ startIndex: 2, endExclusive: 4, avgPrice: 1 });
  });
  it('returns null when fewer slots than the block size', () => {
    expect(findCheapestBlock(fromPrices([5]), 2)).toBeNull();
  });
  it('skips a block whose slots are not adjacent quarter-hours (finding #12151)', () => {
    // [1, 1, 9, 9] with the second slot removed: index window [1, 9] sums to 10
    // but covers 30 min. The only real 2-slot block is the later [9, 9].
    const slots = stepSlots('2026-01-15T12:00:00.000Z', [1, 1, 9, 9]).filter((_, i) => i !== 1);
    expect(findCheapestBlock(slots, 2)).toEqual({ startIndex: 1, endExclusive: 3, avgPrice: 9 });
  });
  it('returns null when every block of that size crosses a hole (finding #12151)', () => {
    const slots = stepSlots('2026-01-15T12:00:00.000Z', [1, 1, 1]).filter((_, i) => i !== 1);
    expect(findCheapestBlock(slots, 2)).toBeNull();
  });
  it('still accepts the spring-forward hour: 02:45 EET and 04:00 EEST are 15 UTC minutes apart', () => {
    // A Helsinki-minute check would call this a hole and drop the only 1h window.
    const slots = stepSlots('2026-03-29T00:30:00.000Z', [1, 1, 1, 1]);
    expect(findCheapestBlock(slots, 4)).toEqual({ startIndex: 0, endExclusive: 4, avgPrice: 1 });
  });
});

describe('findNextCheapWindow', () => {
  const slots = fromPrices([1, 1, 1, 5, 5, 5, 9, 9, 9]); // threshold (1/3) = 5

  it('reports being in a cheap window now and when it ends', () => {
    expect(findNextCheapWindow(slots, 4)).toEqual({ inCheapNow: true, endExclusive: 6 });
  });
  it('finds the next cheap window ahead with minutes-away', () => {
    const r = findNextCheapWindow(fromPrices([9, 9, 1, 1]), 0); // threshold = 1
    expect(r).toEqual({ inCheapNow: false, startIndex: 2, startsIn: 30, price: 1 });
  });
  it('returns null when no cheap slot remains ahead', () => {
    expect(findNextCheapWindow(slots, 6)).toBeNull();
  });
  it('handles currentIndex = -1 (now before the first slot) without throwing', () => {
    const r = findNextCheapWindow(fromPrices([9, 1, 1]), -1); // threshold = 1
    expect(r).toMatchObject({ inCheapNow: false, startIndex: 1 });
  });
  it('counts startsIn in wall-clock minutes across a missing slot (finding #12151)', () => {
    // 14:00, 14:15, [14:30 missing], 14:45 cheap. Index delta 2 is 30 min;
    // the cheap slot starts 45 min after the current one.
    const slots = stepSlots('2026-01-15T12:00:00.000Z', [9, 9, 9, 1, 1, 1]).filter((_, i) => i !== 2);
    expect(findNextCheapWindow(slots, 0)).toEqual({
      inCheapNow: false,
      startIndex: 2,
      startsIn: 45,
      price: 1,
    });
  });
  it('ends the current cheap run at a missing slot instead of jumping the hole (finding #12151)', () => {
    const slots = stepSlots('2026-01-15T12:00:00.000Z', [1, 1, 1, 1, 1, 1]).filter((_, i) => i !== 3);
    expect(findNextCheapWindow(slots, 0)).toEqual({ inCheapNow: true, endExclusive: 3 });
  });
  it('skips a cheap slot whose datetime does not parse', () => {
    const slots = fromPrices([9, 1, 1]);
    slots[1] = { ...slots[1], datetime: 'not-a-date' };
    expect(findNextCheapWindow(slots, 0)).toEqual({
      inCheapNow: false,
      startIndex: 2,
      startsIn: 30,
      price: 1,
    });
  });
});

describe('findPeakBlock gap bridging', () => {
  it('bridges an above-threshold gap of ≤2 slots into one merged run', () => {
    // 10 slots, 100 at [3,4] and [7,8] (gap 5,6 = 2 slots) → merge [3,8].
    const prices = [1, 1, 1, 100, 100, 1, 1, 100, 100, 1];
    const r = findPeakBlock(fromPrices(prices));
    expect(r).toMatchObject({ startIndex: 3, endExclusive: 9 }); // last slot 8, exclusive end 9
    expect(r!.avgPrice).toBeCloseTo((100 + 100 + 1 + 1 + 100 + 100) / 6, 5);
  });
  it('does NOT bridge a gap of 3 slots, keeping the earliest longest run', () => {
    // 100 at [2..5] and [12..15], gap 6..8..11 (>2) → separate; first wins on tie.
    const prices = [1, 1, 100, 100, 100, 100, 1, 1, 1, 1, 1, 1, 100, 100, 100, 100];
    const r = findPeakBlock(fromPrices(prices));
    expect(r).toMatchObject({ startIndex: 2, endExclusive: 6 });
  });
  it('returns null when no merged run reaches the 4-slot (1h) minimum', () => {
    expect(findPeakBlock(fromPrices([100, 100, 100]))).toBeNull();
  });
  it('reports endExclusive past the last slot when the peak abuts the data end', () => {
    const r = findPeakBlock(fromPrices([1, 1, 100, 100, 100, 100]));
    expect(r).toMatchObject({ startIndex: 2, endExclusive: 6 });
  });
  it('does not merge highs across a missing slot into a 1h peak (finding #12151)', () => {
    // Five highs, third removed: four above-threshold slots in the array, but
    // the third present high is 30 min after the second. Each side is 2 slots.
    const slots = stepSlots('2026-01-15T12:00:00.000Z', [100, 100, 100, 100, 100, 1, 1, 1, 1, 1]).filter(
      (_, i) => i !== 2,
    );
    expect(findPeakBlock(slots)).toBeNull();
  });
  it('does not bridge a ≤2-slot index gap that is more than 30 min on the clock (finding #12151)', () => {
    // Dropping the first dip slot leaves an index gap of 1 between the high
    // runs, which the old bridge treated as ≤30 min. The clock gap is 45 min.
    const slots = stepSlots('2026-01-15T12:00:00.000Z', [100, 100, 1, 1, 100, 100, 1, 1, 1, 1]).filter(
      (_, i) => i !== 2,
    );
    expect(findPeakBlock(slots)).toBeNull();
  });
});
