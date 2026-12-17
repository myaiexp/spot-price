# Testing

Frontend JS is unit-tested by the backend vitest runner — both the pure calc modules and glue (`load.js` abort-supersede, `api.js` fetch, renderer copy). `backend/src/frontend/frontend-*.test.ts` import `../../../frontend/js/*.js` (kept out of `dist/` by the `*.test.ts` exclude in `backend/tsconfig.json`, but type-checked by `pnpm typecheck` — `tsconfig.check.json` re-includes tests with `allowJs`, so TS infers the imported JS modules' types; a too-narrow inference is fixed with a JSDoc annotation in the JS, never a cast in the test). From `backend/`: `pnpm test` (full) or `pnpm vitest run frontend-insights-calc` (substring path filter). `pnpm test:coverage` enforces the coverage floor in `backend/vitest.config.ts` (v8 over `src/**/*.ts` and `frontend/js/**/*.js`; the frontend sits outside vitest's root, so it needs `allowExternal` *and* an absolute include path — v8 matches `include` against absolute filenames, and a relative `../frontend/js/**` silently matches nothing). Thresholds are a ratchet set to the measured numbers: raise them when coverage grows, never lower them to pass. The same block also floors each pure price and Helsinki-time module on its own (`calc.js`, `estimator-calc.js`, `insights-calc.js`, `hero-calc.js`, `heatmap-calc.js`, `format.js`, `chart-series.js`, `slot-time.js`, `price-conversion.ts`, `helsinki-time.ts`) and `src/queries/**` at 100, so a drop in one of them fails even when the suite total still clears (finding #12153). Those globs match paths relative to `backend/` — frontend entries are `../frontend/js/...`, not the absolute `include` path. Forgejo has no CI, so run it before deploying test-affecting work. Renderers (`hero.js`, `heatmap.js`, `estimator.js`, `insights.js`, `chart.js`, `tabs.js`) take an optional `{ document }` deps bag (estimator `updateEstimator` and insights also `{ nowMs }`; `initEstimator` also `{ setTimeout, clearTimeout }`; chart also `{ nowMs, Chart, matchMedia }`) so copy tests can call them with `test-support/fake-dom.ts` — no jsdom.

## Coverage

Frontend behaviours pinned across the `frontend-*` tests:

- DST 92/100-slot days
- deadline bound on slot ends (an off-grid deadline excludes the slot containing it), next-day rollover (and a same-day 23:59 end-of-day deadline with tomorrow loaded bounding at tomorrow's first slot, incl. a 23h day, the skipped spring-forward hour, and the earlier fall-back hour)
- `parseDeadlineMinutes` (integer minutes, empty → null)
- past-window filtering (a slot whose exclusive end equals now is dropped)
- the unclamped window-end boundary
- `slotSpanLabel` colon-form spans
- the hero's cheap-rank bands
- the insight cards' per-tab now-index (including the `30 min` / `1h 15min` / exact-hour countdown branches, and a missing quarter-hour where the countdown is wall-clock minutes and a 1h/2h window that would cross the hole is not chosen — finding #12151)
- chart ghost-series wall-clock alignment (not index zip)
- load abort-supersede (aborted rejection does not `showError`, superseded resolve does not overwrite state — for day data and for a late-resolving superseded heatmap)
- isolated renderer throws
- cold heatmap failure `showHeatmapError` vs warm failure keeping the cached grid (`hasCachedHeatmap`)
- heatmap `showHeatmapError` vs empty-data placeholder (Finnish copy pinned on the renderer, not just the callback)
- the heatmap success path (`vko N` caption, Monday-first row labels taken from `row.day` rather than the row index, 0–23 hour headers, per-cell tooltip text and pointer offset, no listeners on greyed cells — `fakeEl` records listeners and exposes `dispatch`)
- day-data fetch failure still starts the heatmap (and a heatmap throw on that path still calls `showHeatmapError`)
- last-known-good on refresh failure (hero `refreshFailed` / stale `klo` notes)
- estimator unpublished-tomorrow vs no-window copy plus the success Halvin/Kallein/Säästö cards (colon spans, euro toFixed(2), including literal 6 kW × 1.5 h strings and an 11 kW × 1.1 h window — ceil(4.4) = 5, not round/floor — finding #12147) and empty-input/no-slot placeholders
- estimator device chips (Sähköauto sets 11 kW / 4 h and `.active`, a second click clears `.active`, Muu empties both inputs) and the 300 ms input debounce (two events, one `updateEstimator`) via `initEstimator`'s `{ document, setTimeout, clearTimeout }` (finding #12152)
- tomorrow-tab midnight fallback
- an enabled Huomenna click re-renders insights+chart
- hero cheap-rank caption/tint/yesterday/empty-state
- insight renderer writes all six fields including placeholders
- `priceToColor` endpoints (including a 0 cell on a negative range)
- zero/negative `collectPrices` and heatmap NUMERIC cells (0 is a real price, not missing)
- empty-week heatmap min/max = 0
- deadline-string / slot-assembly helpers

**Frontend:**

- `frontend-api.test.ts` covers the fetch layer (abort signal on every request, 404 → null, yesterday and tomorrow degrading to null, caller-abort of either still rejecting, today/now network failures still rejecting so last-known-good is kept, `fetchHeatmap` hitting `/porssi/api/prices/heatmap`) against the shared fetch stubs.
- `eurToCents` is pinned next to `formatCents` (numeric chart axis vs display string).
- `findSlotContaining` is called with `HOUR_MS` (hourly 'Nyt' marker) as well as `SLOT_MS`.
- `frontend-ema.test.ts` pins `emaAggregate` bucketing by absolute hour: 23/25 buckets on DST days, a missing `:00` slot still starts its own hour dated at the hour start rather than merging into the previous one (also driven through hourly `renderChart`), and both fall-back 03:xx hours stay apart when the second 03:00 is missing (finding #9929).
- `frontend-chart.test.ts` pins that `renderChart` actually wires those helpers: empty primary paints `Ei hintatietoja saatavilla` without constructing Chart; today+hourly at :20 places the `Nyt` annotation on bucket 0 (HOUR_MS — SLOT_MS would miss); today+15min at :20 places it on slot 1 (SLOT_MS — HOUR_MS would keep hour-start); tomorrow tab omits the marker; ghost datasets equal `alignSecondaryByWallClock` (nulls on spring-forward hour 3), not zip-by-index; a re-render calls the previous instance's `destroy()` before constructing the next; bar mode is `type: 'bar'` with the ghost kept `type: 'line'`; labels reach Chart in colon form (two `03:00` on the fall-back hourly day).
- `frontend-chart-series.test.ts` pins `chartSeries` without a Chart constructor (25/23 hourly buckets on fall-back/spring-forward, now index by absolute instant in the repeated hour, null on empty primary); `frontend-chart-config.test.ts` pins `buildChartConfig` bar/area branches, tick stride (every 12th slot / 3rd hour), tooltip em dash, the primary gradient callback (flat amber when `chartArea` is missing; opaque bar stops vs translucent area stops), reduced motion, and fresh option objects per call.
- Chart ghost alignment includes 15-min fall-back vs fall-back (in-order consume of each duplicated HH:MM) and 25h vs 24h (reuse last value per wall-clock key), not only `{ hourly: true }`.
- `frontend-api.test.ts` and `collectors/sahkotin-fetch.test.ts` spy `AbortSignal.timeout` and pin `FETCH_TIMEOUT_MS` (15s), matching `spot-hinta-fetch.test.ts`.
- `frontend-main.test.ts` pins `init()`'s production `createLoader` deps (`hasCachedData` / `hasCachedHeatmap` / `noteStale` / `tomorrowTab` → `renderTomorrowTab`, 60s `createSlotRefresh`), that `applyPriceBundle` writes the four bundle fields and clears `refreshFailed` after `noteStale` (finding #12148), that the tab, chart-type and resolution toggles all call the injected `renderChart` (the chart toggles without re-rendering insights), and that `init()` boots the estimator once (finding #9927).
- `helsinkiWallClockMs` pins summer/winter offsets, the earlier fall-back instant, and the spring-forward gap mapping to 04:00 EEST.
- `frontend-tabs.test.ts` pins `renderTomorrowTab` through its `{ document }` seam (disable + title, fallback to Tänään, re-enable).
- `frontend-csp.test.ts` pins the no-inline-boot HTML, `main.js` auto-init (skipped under Vitest), and `deploy/nginx-porssi.conf` CSP (finding #7954) plus its `/porssi/api/` `proxy_pass` to `127.0.0.1:3600/api/` (finding #9954).
- `frontend-ui.test.ts` pins `wireToggleGroup` ignoring disabled clicks (checked at click time, not wire time) and `setActive` (exact predicate match; a falsy non-boolean clears rather than flips).

**Backend, utils and deploy:**

- `deploy-units.test.ts` pins the API unit's `NoNewPrivileges`, the tracked `20-sandbox.conf` house set (`MemoryMax=1G`), and the same set on the collector unit at the 512M floor (finding #12174).
- `app-error.test.ts` pins `onError` to JSON `{ error: 'Internal Server Error' }` (not the raw exception).
- `app-cors.test.ts` pins a static `allowHeaders` list (no reflect of `Access-Control-Request-Headers`) and the production origin list (`https://mase.fi` allowed, `http://localhost:5173` denied).
- `connection-timeouts.test.ts` pins finite pg.Pool connect/statement/query timeouts and the idle-client `pool.on('error')` listener (logs, does not throw).
- `day-endpoints.test.ts` drives `/today` `/yesterday` `/tomorrow` through `makeWindowFilterDb` so a shifted Helsinki `[start, end)` fails, and empty yesterday is `200 { slots: [] }`. Its clock is frozen at 00:30 Helsinki (winter and summer), when UTC is still on the previous date, and every date/window is a literal, so a handler taking "today" from UTC `toISOString()` fails (finding #9934).
- `routes/now-cheaper-than.test.ts` also imports `js/hero-calc.js` so the API value and the tint that reads it are asserted together.
- `utils/project-env.test.ts` pins `projectEnvPath` (API and collector entries in `src/` or `dist/` → project-root `.env`, not `backend/.env`).
- `slot-validation.test.ts` and `heatmap-precision.test.ts` drop ±Infinity NUMERIC values the same way as NaN (never JSON-null).
- `utils/price-conversion.test.ts` pins every `vatRateAt` change on both sides of Helsinki (not UTC) midnight and the throw before the first known rate.
- `utils/upstream-retry.test.ts` and `utils/http-retry.test.ts` pin the retry policy (which statuses retry, `Retry-After` seconds/date/cap) and the loop under fake timers: network and timeout rejections and 429/5xx retry on the schedule with a fresh timeout signal each, the last error is rethrown once spent, 404 and a non-JSON 200 are not retried. Tests that drive a retryable failure through a collector (`error-message`, `sahkotin-backfill-error`) step the schedule with `test-support/settle-timers.ts`.
- `utils/http.test.ts` and `collectors/slot-filter.test.ts` pin the shared `fetchUpstreamJson` (timeout, redirect follow, `<source> API error` wording) and `filterValidSlots` skip-warn.
- `index.test.ts` pins `main()` graceful shutdown: missing `DATABASE_URL` throws before listen; SIGTERM waits for `server.close` then `closeDb` then `process.exit(0)`; a 10s guard still drains if close never settles.
- `range-window.test.ts` pins from===to on the 23h spring-forward and 25h fall-back days (and a multi-day range containing the transition), not only winter 24h.

**Collector:**

- `collector.test.ts` pins CLI dispatch: missing `DATABASE_URL` and invalid `--backfill` exit 1 without opening a DB; bare argv calls `collectPrices`; `--backfill=DATE` calls `backfillPrices` with Helsinki midnight (not UTC).
- `collectors/backfill-arg.test.ts` pins `--backfill` / `--backfill=DATE` (date-only → Helsinki midnight, not UTC) / ISO-instant passthrough / invalid dates.
- `collectors/sahkotin-validation.test.ts` pins mixed-slot drop vs all-invalid abort (empty `prices` is still end-of-history) and the backfill write path (MWh→kWh × the slot date's VAT, then `toFixed(5)`, literal 23%/24%/10%/25.5% strings; the Sep 2024 pair shares one chunk).
- `collectors/sahkotin-backfill-window.test.ts` pins that only slots inside the requested `[start, end)` are upserted, and that a chunk of only the exclusive bound does not end the walk.
- `collectors/sahkotin-backfill-resume.test.ts` also pins chunk abutment: chunk N+1's `end` equals chunk N's `start`, each 30 days wide.
- `collectors/sahkotin-backfill-quarter.test.ts` pins resolution by date: `?quarter` on chunks after the 15-min go-live, the crossing chunk clamped to it, hourly before.
- `collectors/gap-scan-pg.test.ts` runs `findMissingQuarters` on PGlite (real Postgres) under UTC and Helsinki session time zones: an empty table yields every quarter of the 25h fall-back and 23h spring-forward windows (start in, end out), seeded tables minus deleted rows yield exactly those rows, and an offset-form stored datetime matches its instant (finding #13898). `gap-scan.test.ts` keeps the fake-execute bounds/params check.
- `collectors/sahkotin-slot-insert.test.ts` pins `sahkotinSlotToInsert`, the conversion both sahkotin paths write through (UTC ISO datetime, Helsinki-dated VAT, 5 decimals — finding #13902).
- `collectors/upsert.test.ts` pins `makePriceInsert` 5-decimal canonicalization (negatives, IEEE-754 `0.1+0.2`) and `upsertPrices` ON CONFLICT (`prices.datetime` target, both `EXCLUDED` price columns).
- `collectors/spot-hinta-fetch.test.ts` pins the live collect URL (`TodayAndDayForward`) and `AbortSignal.timeout(FETCH_TIMEOUT_MS)`.
- `collectors/spot-hinta-nonarray.test.ts`, the empty-list case in `spot-hinta-accounting.test.ts`, and the all-invalid cases in `spot-hinta-validation.test.ts` throw instead of reporting `upserted: 0` (finding #11901). That accounting file also pins `upserted` to a database `rowCount` that is not the batch length, and a null `rowCount` to 0 (finding #12154).

## Test-support doubles

`backend/src/test-support/` holds the shared fakes. New route/collector tests import from there rather than hand-casting `as unknown as Db`. The module is test-only — tsconfig `exclude`s `src/test-support/**` so it stays out of `dist/` (like `*.test.ts`); `pnpm typecheck` still checks it.

**`fake-db.ts`** — WHERE-ignoring / insert-chain / heatmap-execute doubles:

- `makeSelectDb` / `makeCountingSelectDb` — select-chain resolves a fixed result set (counting variant probes cache hits)
- `makeInsertDb` / `makeCountingInsertDb` / `makeCapturingInsertDb` — insert-chain resolves a pg-style `{ rowCount }` (count chunks, or capture the rows written plus the `onConflictDoUpdate` config). `makeInsertDb`'s count is the affected-row count the test supplies, including null; it is not the batch length
- `makeHeatmapExecuteDb` — `getHeatmap`'s two-call `db.execute` protocol (cells, then ISO week-number). Also exposes `lastCellQuery` / `lastWindow` so tests can assert the Helsinki `[Mon 00:00, next Mon 00:00)` SQL bounds (heatmap cannot use `makeWindowFilterDb` — it goes through `db.execute`, not the select-chain). Used by heatmap-week-cache, heatmap-precision, heatmap-cache, and heatmap-window tests

**`window-db.ts`** — WHERE-bound-aware doubles for tests whose contract *is* the query window (`makeSelectDb` ignores WHERE and would hide a shifted bound):

- `makeWindowKeyedDb` — looks up fixtures by the query's `gte` lower bound. Used by `now-yesterday-slot`
- `makeWindowFilterDb` — filters seeded rows by the `[gte, lt)` the handler actually queried, and records that window. Used by `range-window` and `day-endpoints`

**`pg-db.ts`** — `createPgTestDb`: an in-memory PGlite (the Postgres engine in WASM) with the `drizzle/` migrations applied, returned as the app's `Db`, plus `reset` (TRUNCATE prices) and `setTimeZone`. For tests whose contract is what Postgres does with a query (bounds, time zones, equality), which a canned-row fake cannot check. It has no connection string, so it cannot touch the production database. One instance per test file (`beforeAll`), reset per test.

**`fetch-stub.ts`** — `okJson` / `failedResponse` / `stubFetch` / `stubFailedFetch` (`failedResponse` takes optional headers, e.g. `Retry-After`)

**`settle-timers.ts`** — `settle` / `rejectionMessage`: drain fake timers until a promise settles, for code that sleeps between retries

**`fake-dom.ts`** — `fakeEl` / `fakeDocument` / `fakeClassList` / `fakeButton` for renderer tests (getElementById + createElement, no jsdom). `fakeClassList.toggle` matches the DOM: omitted or `undefined` force flips, a boolean force adds or removes. `className` and `classList` share one token set. Button tests use `fakeButton` instead of a local classList.

**`rows.ts`** — `RawRow` / `Slot` types, `row()` / `taxedRow()` (DB rows) and `slot()` / `stepSlots()` (frontend 15-min slots). Frontend tests import these rather than rebuilding `{datetime, priceWithTax, priceNoTax}` per file.
