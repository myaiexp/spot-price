// Tests for createLoader heatmap failure handling (../../../frontend/js/load.js): a cold
// rejection calls showHeatmapError, a warm one keeps the grid, a day-data fetch
// failure still starts the heatmap, and superseded heatmaps are dropped (findings
// #9580, #9930).

import { describe, it, expect } from 'vitest';
import { type HeatmapPayload, abortError, deferred, HEATMAP, makeHarness } from '../test-support/load-harness.js';

describe('createLoader heatmap failure', () => {
  it('calls showHeatmapError when heatmap throws after a day-data fetch failure', async () => {
    const { loader, calls } = makeHarness({
      fetchPriceBundle: async () => {
        throw new Error('network down');
      },
      fetchHeatmap: async () => {
        throw new Error('heatmap down');
      },
    });
    await loader.load();
    await loader.heatmapPromise;
    expect(calls.showError).toHaveLength(1);
    expect(calls.fetchHeatmap).toBe(1);
    expect(calls.showHeatmapError).toEqual([true]);
    expect(calls.renderHeatmap).toBe(0);
    expect(calls.applyHeatmap).toEqual([null]);
  });

  it('calls showHeatmapError on a cold heatmap rejection, not renderHeatmap', async () => {
    const { loader, calls } = makeHarness({
      fetchHeatmap: async () => {
        throw new Error('heatmap down');
      },
    });
    await loader.load();
    await loader.heatmapPromise;
    expect(calls.showHeatmapError).toEqual([true]);
    expect(calls.renderHeatmap).toBe(0);
    expect(calls.applyHeatmap).toEqual([null]);
    // Nothing was cached, so a second cold failure still shows the error.
    await loader.load();
    await loader.heatmapPromise;
    expect(calls.showHeatmapError).toEqual([true, true]);
  });

  it('keeps the last-known-good grid on a warm heatmap refresh failure', async () => {
    const { loader, deps, calls } = makeHarness();
    await loader.load();
    await loader.heatmapPromise;
    expect(calls.renderHeatmap).toBe(1);
    deps.fetchHeatmap = async () => {
      throw new Error('502 Bad Gateway');
    };
    await loader.load();
    await loader.heatmapPromise;
    expect(calls.applyHeatmap).toEqual([HEATMAP]);
    expect(calls.showHeatmapError).toEqual([]);
    expect(calls.renderHeatmap).toBe(1);
    expect(calls.logError.some((args) => String(args[0]).includes('heatmap'))).toBe(true);
  });

  it('keeps both hero and grid when a deploy restart fails the whole refresh', async () => {
    const { loader, deps, calls } = makeHarness();
    await loader.load();
    await loader.heatmapPromise;
    deps.fetchPriceBundle = async () => {
      throw new Error('502 Bad Gateway');
    };
    deps.fetchHeatmap = async () => {
      throw new Error('502 Bad Gateway');
    };
    await loader.load();
    await loader.heatmapPromise;
    expect(calls.showError).toEqual([]);
    expect(calls.noteStale).toBe(1);
    expect(calls.applyHeatmap).toEqual([HEATMAP]);
    expect(calls.showHeatmapError).toEqual([]);
  });

  it('does not treat a renderHeatmap throw as a heatmap load failure', async () => {
    const { loader, calls } = makeHarness({
      renderHeatmap: () => {
        throw new Error('DOM missing');
      },
    });
    await loader.load();
    await loader.heatmapPromise;
    expect(calls.showHeatmapError).toEqual([]);
    expect(calls.applyHeatmap).toEqual([HEATMAP]);
    expect(calls.logError.some((args) => String(args[0]).includes('heatmap'))).toBe(true);
  });

  it('does not showHeatmapError when a superseded heatmap rejects', async () => {
    const heat = deferred<HeatmapPayload>();
    let n = 0;
    const { loader, calls } = makeHarness({
      fetchHeatmap: (signal) => {
        n += 1;
        if (n === 1) {
          signal.addEventListener('abort', () => heat.reject(abortError()));
          return heat.promise;
        }
        return Promise.resolve(HEATMAP);
      },
    });
    const p1 = loader.load();
    await p1;
    const p2 = loader.load();
    await p2;
    await loader.heatmapPromise;
    expect(calls.showHeatmapError).toEqual([]);
    expect(calls.renderHeatmap).toBe(1);
    expect(calls.applyHeatmap).toEqual([HEATMAP]);
  });

  it('does not apply or render a superseded heatmap that resolves after a newer one', async () => {
    // A slow first heatmap that ignores abort and resolves late must not
    // overwrite the newer grid (mirrors the day-data superseded-resolve test).
    const heatA = deferred<HeatmapPayload>();
    const HEATMAP_A = { matrix: [[1]], minPrice: 1, maxPrice: 1 };
    const HEATMAP_B = { matrix: [[2]], minPrice: 2, maxPrice: 2 };
    let n = 0;
    const { loader, calls } = makeHarness({
      fetchHeatmap: () => {
        n += 1;
        return n === 1 ? heatA.promise : Promise.resolve(HEATMAP_B);
      },
    });
    await loader.load();
    const heatmapA = loader.heatmapPromise;
    await loader.load();
    await loader.heatmapPromise;
    expect(calls.applyHeatmap).toEqual([HEATMAP_B]);
    heatA.resolve(HEATMAP_A);
    await heatmapA;
    expect(calls.applyHeatmap).toEqual([HEATMAP_B]);
    expect(calls.renderHeatmap).toBe(1);
  });
});
