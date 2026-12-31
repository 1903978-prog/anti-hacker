# Performance budget

Measured 31 Dec 2026 with `npx tsx scripts/perf-measure.ts 55` (this sandbox, Node, local loopback, one run of 15 warm requests per URL; numbers vary by about 20% between runs, two runs shown where they differ). The script uses throw-away files and never touches `data/`.

## Measured

| What | Fresh database | 55 MB database (100,000 audit rows, 59.8 MB file) |
|---|---|---|
| Open + migrate database | 7 ms | 0.7 ms (already migrated) |
| `createApp` + listen | 8 ms | under 4 ms |
| Startup integrity check (`refreshIntegrity`, runs in `server/index.ts`) | 0.5 ms | 406 to 409 ms (blocks the event loop) |
| Startup total | 14 to 15 ms | 408 to 411 ms |
| `/health` first / warm median | 26 to 41 ms / 1.2 ms | 3.6 ms / 0.7 ms |
| `/health/store` warm | 0.7 ms | 0.5 ms (a re-check runs at most once a minute) |
| `/api/dashboard` first / warm | 7 to 10 ms / 2 ms | 2 to 6 ms / 1.7 to 2.9 ms |
| `/api/audit`, `/api/scans` warm | under 1 ms | 0.6 to 1.5 ms |
| `/api/eees` first / warm | 67 to 79 ms / 40 to 60 ms | 42 to 86 ms / 40 to 63 ms |
| `/app.js` warm | 4 to 7 ms | 3 to 5 ms |

## Budget (locally, warm)

- Startup, fresh database: under 1 s. Startup on a 55 MB database: under 2 s (now about 0.4 s, almost all of it the startup integrity check).
- `/health`: under 100 ms (now about 1 ms). `/health/store` (cached answer): under 100 ms.
- `/api/dashboard`, `/api/audit`, `/api/scans`: under 50 ms (now under 3 ms).
- `/api/eees`: under 100 ms (now about 40 ms; the largest endpoint).
- Event-loop block from the integrity check: under 1 s at 55 MB. If the store grows past about 150 MB, move the check off the main thread or to `PRAGMA quick_check` before this budget breaks.
- Hot queries must keep using an index: enforced by `test/queryPlans.test.ts`.

## What changed in this round

1. `test/queryPlans.test.ts`: `EXPLAIN QUERY PLAN` on 10 hot queries; fails on a full-table SCAN or a TEMP B-TREE sort. All 10 pass today.
2. `/api/eees` reads are cached by file mtime and size (`loadRegistryCached`); a changed, added or removed evidence file is re-read (tested in `test/eees.test.ts`). Before/after: loading and validating the files took 1.3 ms uncached and 0.0 ms cached, so the saving is about 1.3 ms per request. The round-1 estimate that parsing cost about 40 ms was not confirmed: the time is in scoring the 10 apps (about 17 ms) and serialising the answer (about 4 ms plus the criteria it embeds), which this change does not touch.
3. `favicon.svg` is served with `max-age=86400`. `app.js`, `index.html` and every other static file keep `max-age=0` (tested in `test/app.test.ts`).

## Findings not fixed here (not asked, or needs a migration)

- `server/health/report.ts:316` orders `health_scores` by `created_at DESC, id` (ascending id), which cannot use `health_scores_host_created` and adds a TEMP B-TREE sort. `server/scan/catalogue.ts` uses `created_at DESC, id DESC`, which is index-served and is what the guard checks. The table is small; changing the query to `id DESC` would alter tie-breaking, so it is left for its owner.
- `/api/eees` still spends about 40 ms in scoring and serialising. A cache of the scored view would have to account for live results and the clock, so it was not added.
