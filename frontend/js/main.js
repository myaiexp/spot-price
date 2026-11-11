// Entry point: wires controls, loads data, and drives the quarter-hour refresh.
import { state } from './state.js';
import { fetchPriceBundle, fetchHeatmap } from './api.js';
import { wireToggleGroup } from './ui.js';
import { renderHero, showError } from './hero.js';
import { renderChart } from './chart.js';
import { renderInsights } from './insights.js';
import { renderHeatmap, showHeatmapError } from './heatmap.js';
import { updateEstimator, initEstimator } from './estimator.js';
import { SLOT_MS, hasSlots } from './slot-time.js';
import { renderTomorrowTab } from './tabs.js';
import { createLoader, createSlotRefresh } from './load.js';

export const SLOT_REFRESH_MS = 60_000;

function applyPriceBundle({ today, yesterday, tomorrow, now }) {
  state.today = today;
  state.yesterday = yesterday;
  state.tomorrow = tomorrow;
  state.now = now;
  state.refreshFailed = false;
}

export function hasCachedData() {
  return !!state.now?.slot || hasSlots(state.today);
}

// Any successful /heatmap response (even an empty week) is last-known-good; a
// failed fetch leaves null, so the next failure still shows the error.
export function hasCachedHeatmap() {
  return state.heatmap != null;
}

export function noteStale() {
  state.refreshFailed = true;
  try {
    renderHero();
  } catch (err) {
    console.error('Render failed (hero stale note):', err);
  }
}

// Production loader wiring. Extracted so tests can pin hasCachedData / noteStale
// / the renderer list without booting the whole dashboard (finding #7619).
// tomorrowTab must stay first: its fallback to Tänään rewrites state.activeTab,
// which chart and insights read.
/** @returns {Required<import('./load.js').LoaderDeps>} */
export function buildLoaderDeps() {
  return {
    fetchPriceBundle,
    fetchHeatmap,
    applyPriceBundle,
    applyHeatmap: (heatmap) => {
      state.heatmap = heatmap;
    },
    renderers: [
      { name: 'tomorrowTab', run: renderTomorrowTab },
      { name: 'hero', run: renderHero },
      { name: 'chart', run: renderChart },
      { name: 'insights', run: renderInsights },
      { name: 'estimator', run: updateEstimator },
    ],
    renderHeatmap,
    showError,
    showHeatmapError,
    hasCachedData,
    hasCachedHeatmap,
    noteStale,
    logError: (...args) => console.error(...args),
  };
}

/**
 * @param {{
 *   createLoader?: (deps: Required<import('./load.js').LoaderDeps>) => { load: () => unknown, heatmapPromise: Promise<void> },
 *   createSlotRefresh?: (options: { slotMs: number, load: () => unknown }) => { poll: () => unknown },
 *   setInterval?: (fn: () => void, ms: number) => unknown,
 *   initEstimator?: () => void,
 *   renderChart?: () => void,
 *   renderInsights?: () => void,
 * }} [deps]
 */
export function init(deps = {}) {
  const createLoaderFn = deps.createLoader ?? createLoader;
  const createSlotRefreshFn = deps.createSlotRefresh ?? createSlotRefresh;
  const setIntervalFn = deps.setInterval ?? setInterval;
  const initEstimatorFn = deps.initEstimator ?? initEstimator;
  const renderChartFn = deps.renderChart ?? renderChart;
  const renderInsightsFn = deps.renderInsights ?? renderInsights;

  wireToggleGroup('.tab-btn', (btn) => {
    state.activeTab = btn.dataset.tab;
    renderChartFn();
    renderInsightsFn();
  });

  wireToggleGroup('#chartTypeToggle .toggle-btn', (btn) => {
    state.chartType = btn.dataset.value;
    renderChartFn();
  });

  wireToggleGroup('#resolutionToggle .toggle-btn', (btn) => {
    state.resolution = btn.dataset.value;
    renderChartFn();
  });

  initEstimatorFn();

  const loader = createLoaderFn(buildLoaderDeps());
  const refresh = createSlotRefreshFn({
    slotMs: SLOT_MS,
    load: loader.load,
  });
  setIntervalFn(() => refresh.poll(), SLOT_REFRESH_MS);

  loader.load();
}

// Page entry: index.html loads this file as type=module so script-src can
// omit 'unsafe-inline' (finding #7954). Tests import named exports and call
// init() themselves; Vitest sets VITEST so this is a no-op under the runner.
if (!globalThis.process?.env?.VITEST) {
  init();
}
