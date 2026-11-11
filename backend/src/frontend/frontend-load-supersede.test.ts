// Tests for createLoader abort-supersede (../../../frontend/js/load.js): an aborted
// load must not paint an error, and a superseded resolve must not overwrite
// state or render over the newer load (findings #7136, #7109, #7108).

import { describe, it, expect } from 'vitest';
import { type Bundle, abortError, deferred, makeHarness, NOW, TODAY } from '../test-support/load-harness.js';

describe('createLoader abort-supersede', () => {
  it('aborts the previous in-flight controller when a new load starts', () => {
    const signals: AbortSignal[] = [];
    const { loader } = makeHarness({
      fetchPriceBundle: (signal) => {
        signals.push(signal);
        return new Promise(() => {});
      },
    });
    loader.load();
    expect(signals[0].aborted).toBe(false);
    loader.load();
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
  });

  it('does not call showError when an aborted load rejects', async () => {
    const first = deferred<Bundle>();
    let n = 0;
    const { loader, calls } = makeHarness({
      fetchPriceBundle: (signal) => {
        n += 1;
        if (n === 1) {
          signal.addEventListener('abort', () => first.reject(abortError()));
          return first.promise;
        }
        return Promise.resolve({ today: TODAY, yesterday: null, tomorrow: null, now: NOW });
      },
    });
    const p1 = loader.load();
    const p2 = loader.load();
    await p1;
    await p2;
    expect(calls.showError).toEqual([]);
  });

  it('does not apply or render a superseded load that resolves after a newer one', async () => {
    const first = deferred<Bundle>();
    let n = 0;
    const newer = { slots: [{ datetime: 'newer' }] };
    const { loader, calls } = makeHarness({
      fetchPriceBundle: () => {
        n += 1;
        if (n === 1) return first.promise;
        return Promise.resolve({ today: newer, yesterday: null, tomorrow: { slots: [1] }, now: NOW });
      },
    });
    const p1 = loader.load();
    const p2 = loader.load();
    await p2;
    expect(calls.apply[0].today).toBe(newer);
    expect(calls.renderers).toEqual(['hero', 'chart', 'insights', 'estimator']);
    first.resolve({ today: TODAY, yesterday: null, tomorrow: null, now: NOW });
    await p1;
    expect(calls.apply).toHaveLength(1);
    expect(calls.apply[0].today).toBe(newer);
    expect(calls.renderers).toEqual(['hero', 'chart', 'insights', 'estimator']);
  });
});
