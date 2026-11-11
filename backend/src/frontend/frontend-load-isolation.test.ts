// Tests for createLoader fetch vs render isolation (../../../frontend/js/load.js):
// render exceptions stay apart from fetch failures, and a refresh blip keeps
// last-known-good data instead of wiping the hero (findings #7102, #7101, #7621).

import { describe, it, expect } from 'vitest';
import { HEATMAP, makeHarness } from '../test-support/load-harness.js';

describe('createLoader fetch vs render isolation', () => {
  it('calls showError on a non-abort fetch rejection with no cached data', async () => {
    const { loader, calls } = makeHarness({
      fetchPriceBundle: async () => {
        throw new Error('network down');
      },
    });
    await loader.load();
    await loader.heatmapPromise;
    expect(calls.showError).toHaveLength(1);
    expect(calls.showError[0]).toMatch(/Tietojen lataus epäonnistui/);
    expect(calls.noteStale).toBe(0);
    expect(calls.apply).toEqual([]);
    expect(calls.renderers).toEqual([]);
    expect(calls.fetchHeatmap).toBe(1);
    expect(calls.applyHeatmap).toEqual([HEATMAP]);
    expect(calls.showHeatmapError).toEqual([]);
    expect(calls.renderHeatmap).toBe(1);
  });

  it('keeps last-known-good data on a refresh failure instead of showError', async () => {
    const { loader, deps, calls } = makeHarness();
    await loader.load();
    await loader.heatmapPromise;
    expect(calls.apply).toHaveLength(1);
    expect(calls.fetchHeatmap).toBe(1);
    deps.fetchPriceBundle = async () => {
      throw new Error('blip');
    };
    await loader.load();
    await loader.heatmapPromise;
    expect(calls.showError).toEqual([]);
    expect(calls.noteStale).toBe(1);
    expect(calls.apply).toHaveLength(1);
    expect(calls.fetchHeatmap).toBe(2);
    expect(calls.applyHeatmap).toEqual([HEATMAP, HEATMAP]);
    expect(calls.showHeatmapError).toEqual([]);
  });

  it('still runs later renderers when one throws, and does not showError', async () => {
    const { loader, calls } = makeHarness({ chartThrows: true });
    await loader.load();
    expect(calls.renderers).toEqual(['hero', 'chart', 'insights', 'estimator']);
    expect(calls.showError).toEqual([]);
    expect(calls.logError.some((args) => String(args[0]).includes('chart'))).toBe(true);
  });
});
