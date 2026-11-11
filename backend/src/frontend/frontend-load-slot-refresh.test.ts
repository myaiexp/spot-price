// Tests for createSlotRefresh (../../../frontend/js/load.js): load() fires once when
// Date.now() crosses a 15-min slot boundary, never within one bucket.

import { describe, it, expect } from 'vitest';
import { createSlotRefresh } from '../../../frontend/js/load.js';
import { SLOT_MS } from '../test-support/load-harness.js';

describe('createSlotRefresh', () => {
  it('does not load while the quarter-hour bucket is unchanged', () => {
    let now = SLOT_MS * 10 + 1000;
    const loads: number[] = [];
    const refresh = createSlotRefresh({
      slotMs: SLOT_MS,
      now: () => now,
      load: () => loads.push(now),
    });
    expect(refresh.poll()).toBe(false);
    now += 1000;
    expect(refresh.poll()).toBe(false);
    expect(loads).toHaveLength(0);
  });

  it('loads once when the quarter-hour bucket advances', () => {
    let now = SLOT_MS * 10;
    const loads: number[] = [];
    const refresh = createSlotRefresh({
      slotMs: SLOT_MS,
      now: () => now,
      load: () => loads.push(now),
    });
    now = SLOT_MS * 11;
    expect(refresh.poll()).toBe(true);
    expect(loads).toEqual([SLOT_MS * 11]);
    expect(refresh.poll()).toBe(false);
  });
});
