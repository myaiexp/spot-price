# Collector and backfill

`src/collector.ts` is a thin CLI entry only — compiled to `dist/collector.js` and run by the `spot-price-collector` systemd timer every 15 min. Collect/backfill logic lives in side-effect-free library modules; conversion + HTTP helpers in `src/utils/`. `main(argv, deps)` is the testable dispatch (returns an exit code, never `process.exit`); the CLI is `isMainModule`-guarded so importing the file in vitest does not collect. Invalid `--backfill` and a missing `DATABASE_URL` both exit 1 without opening a connection.

| Module | Role |
| --- | --- |
| `src/collectors/spot-hinta.ts` | Live 15-min collect from spot-hinta.fi (`TodayAndDayForward`) |
| `src/collectors/sahkotin.ts` | Historical backfill: hourly Dec 2012 → Sep 2025, 15-min from Oct 2025 |
| `src/collectors/upsert.ts` | Shared upsert into Postgres |
| `src/collectors/slot-filter.ts` | Shared guard-filter + skip-count warning for upstream slots |
| `src/collectors/backfill-arg.ts` | `--backfill` / `--backfill=DATE` CLI parse (`walkBackFrom` exclusive bound) |
| `src/collectors/gap-scan.ts` | Missing quarter-hours in the last 7 closed Helsinki days |
| `src/collectors/gap-repair.ts` | Fill those from sahkotin.fi's 15-min series |

Both the API (`backend/src/index.ts`) and this CLI refuse to start without `DATABASE_URL`.

## Live collect

Timer fires `dist/collector.js` with no flags. Upserts today's (and already-published tomorrow's) 15-min slots from spot-hinta.fi. Prices arrive already in EUR/kWh with and without tax. A non-array body, an empty list, or a non-empty list with no valid slots throws, and `collector.ts` maps that to exit 1 so the oneshot shows as failed (finding #11901). A mixed batch still drops the bad slots and upserts the rest. An empty list is not success here: `TodayAndDayForward` is the live day, unlike a sahkotin chunk where `prices: []` means end of history.

## Gap repair

A failed live run is rewritten by the next successful one only while its quarters are still inside `TodayAndDayForward`. Once a Helsinki day closes, nothing on the live path rewrites it. So every timer run, after the live collect and whether or not it succeeded, scans `[Helsinki midnight 7 days ago, Helsinki today 00:00)` for 15-min instants with no row (`generate_series` anti-join, at most 672 slots). If it finds any, one `sahkotin.fi/prices?quarter` request covers the first to the last missing slot, and only the missing instants are written. Both sahkotin paths build rows with `sahkotinSlotToInsert` (`sahkotin.ts`): EUR/MWh → EUR/kWh, VAT from `vatRateAt` at the slot's instant, datetime stored as the UTC ISO instant.

Rows spot-hinta wrote are never overwritten. Checked against prod: repaired rows match the spot-hinta rows to the stored 5 decimals, `price_with_tax` included. The run exits 1 when the repair throws or a slot stays unfilled. That failed oneshot is the alert: helm's health monitor `services` check reports `failed: spot-price-collector` as critical, so a gap sahkotin cannot fill keeps alerting until it leaves the 7-day window. History before the 15-min go-live (Oct 2025) is hourly by design; anything older than 7 days is outside the scan.

## Backfill

sahkotin.fi API, hourly data from Dec 2012, EUR/MWh → EUR/kWh × (1 + VAT). Chunks ending after `QUARTER_RESOLUTION_START` (2025-09-30T22:00Z, CET midnight of 1 Oct 2025, when the day-ahead market went 15-min) fetch `?quarter`; the chunk that crosses it is clamped to start there, and every older chunk is hourly. The reason for the clamp: before the go-live, `?quarter` repeats each hourly price four times, which would write fake quarters. After it, the hourly series is the average of the four quarters, and upserting it would overwrite 15-min hour-start rows and leave the :15/:30/:45 rows unchanged. The rate is the one in force on the slot's **Helsinki date**, not today's: `vatRateAt` in `src/utils/price-conversion.ts` holds the dated table (23% → 24% from 2013-01-01, 10% for 2022-12-01…2023-04-30, 25.5% from 2024-09-01), boundaries at Helsinki midnight. When the rate changes, append a row there and re-run `--backfill=<first day after the affected span>` so the upsert rewrites the stored rows (finding #9575).

Both collectors fetch through `fetchUpstreamJson` (`src/utils/http.ts`: 15s timeout per attempt, redirect follow, `<source> API error: <status>` with sanitized statusText, and the retry policy in `src/utils/upstream-retry.ts` — a rejected fetch or a 429/5xx is retried after 5 s / 15 s / 30 s, `Retry-After` lengthens a step and one over 30 s fails at once, other 4xx and a non-JSON 200 are not retried; each retry logs a warning and the last error is rethrown, so a run that still fails exits 1) and filter through `filterValidSlots` (`src/collectors/slot-filter.ts`). Malformed slots (empty/unparseable `date`, non-finite `value`) are dropped and the skip count is logged, matching live collect. `prices: []` is the only end-of-history signal: a body without a `prices` array (error object, bare array, renamed key) throws (finding #13900), and so does a non-empty `prices` array that filters to nothing — either would otherwise end the walk with exit 0 and leave older history unwritten. Live collect (spot-hinta) skips the same class of DateTime garbage so one bad slot cannot poison the upsert, and throws when the whole payload is non-array, empty, or all-invalid.

Scripts live in `backend/package.json` and run `node dist/collector.js` (`dist/` is gitignored). From repo root:

```
cd backend && pnpm build && pnpm backfill                       # full history
cd backend && pnpm build && pnpm collect --backfill=2024-01-01  # resume
```

Those commands set cwd to `backend/` (the collector unit's `WorkingDirectory` is the same). The CLI loads the project-root `.env` by path from its entry file via `utils/project-env.ts` (`src/` or `dist/` → `../../.env`, shared with the API's `index.ts`), not `cwd/.env` — `backend/.env` does not exist. systemd `EnvironmentFile` injects that same file before start; dotenv does not override an already-set `DATABASE_URL`.

The default exclusive upper bound is Helsinki local midnight of the current Helsinki day — live spot-hinta owns Helsinki today. `--backfill=YYYY-MM-DD` maps to `walkBackFrom` at Helsinki midnight of that day (not UTC midnight — that would be 02:00/03:00 Helsinki and walk into the named day's first hours). A full ISO instant is kept as-is. The walk moves *backwards* from that exclusive upper bound, one 30-day chunk at a time, and the next chunk's `end` is the previous chunk's `start` (no gap, no overlap). Returned slots outside that chunk's `[start, end)` are dropped before upsert — an inclusive upstream `end` must not write the bound (Helsinki today 00:00 on the first chunk) over the live 15-min row. Only an empty `prices` array ends the walk; a non-empty chunk whose slots are all outside the window does not.

Deploy (port, units, `.env`): `CLAUDE.md` Deploy.
