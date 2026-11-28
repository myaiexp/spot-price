// Pins the collector CLI dispatch (finding #7904). parseBackfillArg and the
// collect/backfill libraries are covered elsewhere; this file is the wiring
// that decides which one runs and with which walkBackFrom. Importing
// collector.ts must not itself collect — main() is the testable entry.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { main } from './collector.js';
import type { Db } from './db/connection.js';
import { firstCall } from './test-support/mock-calls.js';
import { getHelsinkiDateRange } from './utils/helsinki-time.js';
import type { GapRepairResult } from './collectors/gap-repair.js';

const fakeDb = {} as Db;

function makeDeps() {
  const createDb = vi.fn(() => fakeDb);
  const collectPrices = vi.fn(async () => ({ upserted: 3 }));
  const backfillPrices = vi.fn(async (_db: Db, _opts?: { walkBackFrom?: Date }) => ({ totalUpserted: 7 }));
  const repairRecentGaps = vi.fn(async (_db: Db): Promise<GapRepairResult> => ({ missing: 0, filled: 0, unfilled: [] }));
  return {
    env: { DATABASE_URL: 'postgres://spot-price/test' },
    createDb,
    collectPrices,
    backfillPrices,
    repairRecentGaps,
  };
}

describe('collector CLI main (finding #7904)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exits 1 and does not touch the DB when DATABASE_URL is missing', async () => {
    const deps = makeDeps();
    const code = await main(['node', 'collector.js'], { ...deps, env: {} });
    expect(code).toBe(1);
    expect(deps.createDb).not.toHaveBeenCalled();
    expect(deps.collectPrices).not.toHaveBeenCalled();
    expect(deps.backfillPrices).not.toHaveBeenCalled();
  });

  it('calls collectPrices on bare argv (live 15-min collect)', async () => {
    const deps = makeDeps();
    const code = await main(['node', 'collector.js'], deps);
    expect(code).toBe(0);
    expect(deps.createDb).toHaveBeenCalledWith('postgres://spot-price/test');
    expect(deps.collectPrices).toHaveBeenCalledOnce();
    expect(deps.collectPrices).toHaveBeenCalledWith(fakeDb);
    expect(deps.backfillPrices).not.toHaveBeenCalled();
  });

  it('calls backfillPrices with Helsinki midnight for --backfill=YYYY-MM-DD', async () => {
    // Winter: 2024-01-01 00:00 Helsinki is 2023-12-31T22:00:00Z. new Date('2024-01-01')
    // is UTC midnight — 2h into the named Helsinki day — and would walk sahkotin
    // hourly rows into live spot-hinta ownership of Helsinki today.
    const deps = makeDeps();
    const code = await main(['node', 'collector.js', '--backfill=2024-01-01'], deps);
    expect(code).toBe(0);
    expect(deps.collectPrices).not.toHaveBeenCalled();
    expect(deps.backfillPrices).toHaveBeenCalledOnce();
    const [, opts] = firstCall(deps.backfillPrices);
    expect(opts?.walkBackFrom?.toISOString()).toBe(
      getHelsinkiDateRange('2024-01-01').start.toISOString(),
    );
    expect(opts?.walkBackFrom?.toISOString()).toBe('2023-12-31T22:00:00.000Z');
  });

  it('calls backfillPrices with no walkBackFrom for a bare --backfill', async () => {
    const deps = makeDeps();
    const code = await main(['node', 'collector.js', '--backfill'], deps);
    expect(code).toBe(0);
    expect(deps.collectPrices).not.toHaveBeenCalled();
    expect(deps.backfillPrices).toHaveBeenCalledOnce();
    expect(deps.backfillPrices).toHaveBeenCalledWith(fakeDb, {});
  });

  // The exit code is the systemd timer's only failure signal: a collect that
  // throws and still returns 0 would show a failed 15-minute run as success.
  it('exits 1 when collectPrices rejects after opening the DB (finding #9935)', async () => {
    const deps = makeDeps();
    deps.collectPrices.mockRejectedValueOnce(new Error('upstream down'));
    const code = await main(['node', 'collector.js'], deps);
    expect(code).toBe(1);
    expect(deps.createDb).toHaveBeenCalledWith('postgres://spot-price/test');
    expect(deps.collectPrices).toHaveBeenCalledOnce();
    expect(console.log).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith('Operation failed:', 'upstream down');
  });

  it('exits 1 when backfillPrices rejects after opening the DB (finding #9935)', async () => {
    const deps = makeDeps();
    deps.backfillPrices.mockRejectedValueOnce(new Error('upstream down'));
    const code = await main(['node', 'collector.js', '--backfill'], deps);
    expect(code).toBe(1);
    expect(deps.createDb).toHaveBeenCalledWith('postgres://spot-price/test');
    expect(deps.backfillPrices).toHaveBeenCalledOnce();
    expect(console.log).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith('Operation failed:', 'upstream down');
  });

  it('exits 1 and does not touch the DB for an invalid --backfill date', async () => {
    const deps = makeDeps();
    const code = await main(['node', 'collector.js', '--backfill=nope'], deps);
    expect(code).toBe(1);
    expect(deps.createDb).not.toHaveBeenCalled();
    expect(deps.collectPrices).not.toHaveBeenCalled();
    expect(deps.backfillPrices).not.toHaveBeenCalled();
  });
});

// A failed run is rewritten by the next one only while its quarters are still in
// spot-hinta's today+tomorrow window. The gap repair covers the closed days after
// that, and a gap it cannot fill fails the unit so the health monitor's
// failed-unit alert fires (idea #6453).
describe('collector CLI gap repair (idea #6453)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('runs the gap repair on the live collect, after collectPrices', async () => {
    const deps = makeDeps();
    const code = await main(['node', 'collector.js'], deps);
    expect(code).toBe(0);
    expect(deps.repairRecentGaps).toHaveBeenCalledOnce();
    expect(deps.repairRecentGaps).toHaveBeenCalledWith(fakeDb);
    expect(deps.collectPrices.mock.invocationCallOrder[0]).toBeLessThan(
      deps.repairRecentGaps.mock.invocationCallOrder[0],
    );
  });

  it('logs a filled gap and still exits 0', async () => {
    const deps = makeDeps();
    deps.repairRecentGaps.mockResolvedValueOnce({ missing: 2, filled: 2, unfilled: [] });
    const code = await main(['node', 'collector.js'], deps);
    expect(code).toBe(0);
    expect(console.log).toHaveBeenCalledWith('Gap repair: filled 2 of 2 missing quarter-hour(s) from sahkotin.fi');
  });

  it('exits 1 when a gap stays unfilled after the repair', async () => {
    const deps = makeDeps();
    deps.repairRecentGaps.mockResolvedValueOnce({
      missing: 3,
      filled: 1,
      unfilled: ['2026-11-25T10:30:00.000Z', '2026-11-25T10:45:00.000Z'],
    });
    const code = await main(['node', 'collector.js'], deps);
    expect(code).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      'Gap repair: 2 quarter-hour(s) still missing (first 2026-11-25T10:30:00.000Z, last 2026-11-25T10:45:00.000Z)',
    );
  });

  it('exits 1 when the gap repair throws, even though collectPrices succeeded', async () => {
    const deps = makeDeps();
    deps.repairRecentGaps.mockRejectedValueOnce(new Error('sahkotin.fi API error: 503'));
    const code = await main(['node', 'collector.js'], deps);
    expect(code).toBe(1);
    expect(console.log).toHaveBeenCalledWith('Collection complete: 3 rows upserted');
    expect(console.error).toHaveBeenCalledWith('Gap repair failed:', 'sahkotin.fi API error: 503');
  });

  it('still runs the gap repair when collectPrices rejects — the two upstreams fail independently', async () => {
    const deps = makeDeps();
    deps.collectPrices.mockRejectedValueOnce(new Error('upstream down'));
    deps.repairRecentGaps.mockResolvedValueOnce({ missing: 1, filled: 1, unfilled: [] });
    const code = await main(['node', 'collector.js'], deps);
    expect(code).toBe(1);
    expect(deps.repairRecentGaps).toHaveBeenCalledOnce();
  });

  it('does not run the gap repair on --backfill', async () => {
    const deps = makeDeps();
    await main(['node', 'collector.js', '--backfill'], deps);
    expect(deps.repairRecentGaps).not.toHaveBeenCalled();
  });
});
