# Collector and backfill

`src/collector.ts` is a thin CLI entry only — compiled to `dist/collector.js` and run by the `spot-price-collector` systemd timer every 15 min. Collect/backfill logic lives in side-effect-free library modules; conversion + HTTP helpers in `src/utils/`. `main(argv, deps)` is the testable dispatch (returns an exit code, never `process.exit`); the CLI is `isMainModule`-guarded so importing the file in vitest does not collect. Invalid `--backfill` and a missing `DATABASE_URL` both exit 1 without opening a connection.

| Module | Role |
| --- | --- |
| `src/collectors/spot-hinta.ts` | Live 15-min collect from spot-hinta.fi (`TodayAndDayForward`) |
| `src/collectors/sahkotin.ts` | Historical hourly backfill (Dec 2012 onward) |
| `src/collectors/upsert.ts` | Shared upsert into Postgres |
| `src/collectors/slot-filter.ts` | Shared guard-filter + skip-count warning for upstream slots |
| `src/collectors/backfill-arg.ts` | `--backfill` / `--backfill=DATE` CLI parse (`walkBackFrom` exclusive bound) |

Both the API (`backend/src/index.ts`) and this CLI refuse to start without `DATABASE_URL`.

## Live collect

Timer fires `dist/collector.js` with no flags. Upserts today's (and already-published tomorrow's) 15-min slots from spot-hinta.fi. Prices arrive already in EUR/kWh with and without tax. A non-array body, an empty list, or a non-empty list with no valid slots throws, and `collector.ts` maps that to exit 1 so the oneshot shows as failed (finding #11901). A mixed batch still drops the bad slots and upserts the rest. An empty list is not success here: `TodayAndDayForward` is the live day, unlike a sahkotin chunk where `prices: []` means end of history.

## Backfill

sahkotin.fi API, hourly data from Dec 2012, EUR/MWh → EUR/kWh × (1 + VAT). The rate is the one in force on the slot's **Helsinki date**, not today's: `vatRateAt` in `src/utils/price-conversion.ts` holds the dated table (23% → 24% from 2013-01-01, 10% for 2022-12-01…2023-04-30, 25.5% from 2024-09-01), boundaries at Helsinki midnight. When the rate changes, append a row there and re-run `--backfill=<first day after the affected span>` so the upsert rewrites the stored rows (finding #9575).

Both collectors fetch through `fetchUpstreamJson` (`src/utils/http.ts`: 15s timeout per attempt, redirect follow, `<source> API error: <status>` with sanitized statusText, and the retry policy in `src/utils/upstream-retry.ts` — a rejected fetch or a 429/5xx is retried after 5 s / 15 s / 30 s, `Retry-After` lengthens a step and one over 30 s fails at once, other 4xx and a non-JSON 200 are not retried; each retry logs a warning and the last error is rethrown, so a run that still fails exits 1) and filter through `filterValidSlots` (`src/collectors/slot-filter.ts`). Malformed slots (empty/unparseable `date`, non-finite `value`) are dropped and the skip count is logged, matching live collect. A non-empty `prices` array that filters to nothing throws — it is not end-of-history (`prices: []`), which would truncate the rest of the walk. Live collect (spot-hinta) skips the same class of DateTime garbage so one bad slot cannot poison the upsert, and throws when the whole payload is non-array, empty, or all-invalid.

Scripts live in `backend/package.json` and run `node dist/collector.js` (`dist/` is gitignored). From repo root:

```
cd backend && pnpm build && pnpm backfill                       # full history
cd backend && pnpm build && pnpm collect --backfill=2024-01-01  # resume
```

Those commands set cwd to `backend/` (the collector unit's `WorkingDirectory` is the same). The CLI loads the project-root `.env` by path from its entry file via `utils/project-env.ts` (`src/` or `dist/` → `../../.env`, shared with the API's `index.ts`), not `cwd/.env` — `backend/.env` does not exist. systemd `EnvironmentFile` injects that same file before start; dotenv does not override an already-set `DATABASE_URL`.

The default exclusive upper bound is Helsinki local midnight of the current Helsinki day — live spot-hinta owns Helsinki today. `--backfill=YYYY-MM-DD` maps to `walkBackFrom` at Helsinki midnight of that day (not UTC midnight — that would be 02:00/03:00 Helsinki and walk into the named day's first hours). A full ISO instant is kept as-is. The walk moves *backwards* from that exclusive upper bound, one 30-day chunk at a time, and the next chunk's `end` is the previous chunk's `start` (no gap, no overlap). Returned slots outside that chunk's `[start, end)` are dropped before upsert — an inclusive upstream `end` must not write the bound (Helsinki today 00:00 on the first chunk) over the live 15-min row. Only an empty `prices` array ends the walk; a non-empty chunk whose slots are all outside the window does not.

Deploy (port, units, `.env`): `CLAUDE.md` Deploy.
