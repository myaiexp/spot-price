// Shared loader harness for the frontend-load-*.test.ts files: fixtures, deferred, call recorder.

import type { LoaderDeps } from '../../../frontend/js/load.js';
import { createLoader } from '../../../frontend/js/load.js';

export const TODAY = { slots: [{ datetime: '2026-07-18T00:00:00.000Z' }] };
export const NOW = { slot: { priceWithTax: 0.05 } };
export const HEATMAP = { matrix: [[]], minPrice: 0, maxPrice: 1 };
export const SLOT_MS = 15 * 60 * 1000;

export function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function abortError() {
  return new DOMException('The operation was aborted.', 'AbortError');
}

export type Bundle = Parameters<LoaderDeps['applyPriceBundle']>[0];
export type HeatmapPayload = Parameters<NonNullable<LoaderDeps['applyHeatmap']>>[0] & object;

export function makeHarness({
  chartThrows = false,
  ...overrides
}: { chartThrows?: boolean } & Partial<LoaderDeps> = {}) {
  const calls = {
    showError: [] as string[],
    showHeatmapError: [] as boolean[],
    renderers: [] as string[],
    apply: [] as Bundle[],
    applyHeatmap: [] as unknown[],
    renderHeatmap: 0,
    fetchHeatmap: 0,
    noteStale: 0,
    logError: [] as unknown[][],
  };
  let cached: unknown = null;
  let cachedHeatmap: unknown = null;
  const deps: LoaderDeps = {
    fetchPriceBundle: async () => ({ today: TODAY, yesterday: null, tomorrow: null, now: NOW }),
    fetchHeatmap: async () => HEATMAP,
    applyPriceBundle: (bundle) => {
      calls.apply.push(bundle);
      cached = bundle.today;
    },
    applyHeatmap: (heatmap) => {
      calls.applyHeatmap.push(heatmap);
      cachedHeatmap = heatmap;
    },
    renderers: [
      { name: 'hero', run: () => calls.renderers.push('hero') },
      {
        name: 'chart',
        run: () => {
          calls.renderers.push('chart');
          if (chartThrows) throw new ReferenceError('Chart is not defined');
        },
      },
      { name: 'insights', run: () => calls.renderers.push('insights') },
      { name: 'estimator', run: () => calls.renderers.push('estimator') },
    ],
    renderHeatmap: () => {
      calls.renderHeatmap += 1;
    },
    showError: (msg) => calls.showError.push(msg),
    showHeatmapError: () => calls.showHeatmapError.push(true),
    hasCachedData: () => !!cached,
    hasCachedHeatmap: () => cachedHeatmap != null,
    noteStale: () => {
      calls.noteStale += 1;
    },
    logError: (...args) => calls.logError.push(args),
    ...overrides,
  };
  const innerFetchHeatmap = deps.fetchHeatmap;
  deps.fetchHeatmap = (signal) => {
    calls.fetchHeatmap += 1;
    return innerFetchHeatmap(signal);
  };
  return { loader: createLoader(deps), deps, calls };
}
