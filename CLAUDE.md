# Spot Price

> Finnish electricity spot price tracker with historical data and comparison views.

This file is a **map**, not a manual. Standing architecture lives in `docs/*.md`. `docs/plans/` holds the frozen Phase 1–2 design and implementation records — they still describe a single-file frontend, port 3500, and a tsx-run collector, all contradicted by current code.

## Key Patterns

- **Backend**: Hono `createApp(db)` factory, `routes/` over a `queries/` layer (`day.ts`, `now.ts`, `heatmap.ts`), Drizzle ORM. Diet-app pattern — [`docs/backend.md`](docs/backend.md)
- **Frontend**: no-build ES-module app (pure calc vs. render modules, including `state.js` / `ui.js` / `load.js`; DST slot indexing; abort/supersede, last-known-good; behaviour decisions such as peak detection) — [`docs/frontend.md`](docs/frontend.md)
- **Time**: every time is a Helsinki wall-clock time with DST-aware UTC conversion (`utils/helsinki-time.ts`, `frontend/js/slot-time.js`)
- **Window bounds & cheap-rank polarity**: exclusive `endExclusive` everywhere; `GET /now` `cheaperThanPercent` is high=cheap — [`docs/windows.md`](docs/windows.md)
- **Collection**: systemd timer → `dist/collector.js` (live collect + 7-day gap repair); sahkotin historical backfill — [`docs/collector.md`](docs/collector.md)
- **Testing**: backend vitest runs `frontend-*.test.ts` from `backend/src/frontend/` (not the src root); shared doubles in `test-support/` (including heatmap-execute and window-db builders) — [`docs/testing.md`](docs/testing.md)
- **EMA** (α=0.3) buckets by Helsinki wall-clock hour (DST-correct 23/25h days, not a fixed 4-slot slice)
- **Heatmap** is the current week's actual hourly prices (SQL-aggregated), greyed cells for missing data — not a historical EMA

## Commands

From `backend/` (pnpm only; `pnpm-workspace.yaml` holds the pnpm settings): `pnpm typecheck` (build config + tests via `tsconfig.check.json`), `pnpm test`, `pnpm test:coverage` (coverage floors), `pnpm build`.

## Rules that bite

- **Dependency hygiene**: `backend/pnpm-workspace.yaml` `overrides` aliases deprecated `@esbuild-kit/esm-loader` (declared by drizzle-kit but never imported — it uses tsx) to `get-tsconfig`; the override also covers transitive `@esbuild-kit/core-utils` so the deprecated chain and `esbuild@0.18.20` cannot come back. Don't remove it.
- **Webfont build config** is repo-root `fonts.json` (its `out` is `frontend/fonts`); it must not move back under `frontend/`, or the deploy rsync publishes it.

## Deploy

- Port 3600 · `spot-price.service` · `spot-price-collector.timer` (every 15 min). Units tracked at `deploy/spot-price.service`, `deploy/spot-price-collector.service`, `deploy/spot-price-collector.timer` (finding #6487). The API sandbox is the drop-in `deploy/spot-price.service.d/20-sandbox.conf`; the collector carries the same directives in its unit (finding #12174). Edit the tracked file, then `sudo cp` it to the matching path under `/etc/systemd/system/` (the drop-in goes in `spot-price.service.d/`) and `sudo systemctl daemon-reload`.
- Postgres via `DATABASE_URL` (database `porssi`). Required by the API and collector; loaded from the project `.env` (systemd `EnvironmentFile`).
- `deploy` — the VPS-wide deploy script at `~/.local/bin/deploy` (shared by every project, not in this repo): merges the worktree branch to master, pushes to forgejo + restarts `spot-price.service` (the collector is timer-driven and picks up new code on its next fire). After the push, `deploy`'s server build (helm `scripts/server-build.d/spot-price.sh`) runs `pnpm install --frozen-lockfile && pnpm build` in `backend/` and **rsyncs the whole `frontend/` tree** (index.html + `favicon.svg` + `css/` + `js/` + `fonts/`) to `/var/www/html/porssi/` — `frontend/` holds only browser assets, so publishing it wholesale is safe. Tests and other config stay in `backend/`.
- nginx: `location /porssi` serves the static SPA and sets CSP (and re-lists server-level security headers — nginx `add_header` is all-or-nothing); `location /porssi/api/` proxies to `http://127.0.0.1:3600/api/` (prefix stripped; longest-prefix match keeps API paths out of the SPA `try_files` fallback). Snippet with both blocks: `deploy/nginx-porssi.conf`. Live copy is in `/etc/nginx/sites-enabled/default`.
