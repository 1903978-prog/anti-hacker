# SecVal runbook: rollback, restore, drill, health, kill switch

Written 31 Dec 2026 from the code on commit b85a7b7 (local candidate "bundle B"). Everything here was read from the code and config named next to it. Nothing was run against production; each step marked "not verified live" has never been exercised by this document's author. Env var NAMES only; never write or paste values.

Any production action below (rollback, restore onto the live store, changing a Render setting) needs Livio's written approval for that action (AEOS section 4; CLAUDE.md section 0 rule 8).

## 1. Roll back SecVal

Facts from `server/deploy/rollback.ts`, `server/app.ts` and `render.yaml`:
- Render auto-deploys `integration` only after CI passes (`autoDeployTrigger: checksPass`). A rollback reuses an earlier build and changes no settings; the API rollback leaves auto-deploy on, so the next push to `integration` deploys again.
- A rollback does not touch the database. The store lives outside the build (Litestream on Backblaze, see section 2), so a code rollback does not undo data. Migrations are additive and numbered, so an older build opens a store that a newer build has migrated (not verified live: test an old build against a migrated copy before relying on this for a specific release).

### A. From SecVal itself (needs login)
1. `GET /api/deploys` lists the 10 most recent Render deploys (id `dep-...`, status, 7-character commit, first line of message, time, `current`, `canRollBack`). `status: "not-connected"` means `RENDER_API_KEY` is not set on the service (`RENDER_SERVICE_ID` is set by Render itself).
2. `POST /api/rollback` with body `{"deployId":"dep-xxxxxxxx"}`. It only accepts an id that is in that recent list, is not the live one, and was live or deactivated at some point. Otherwise it answers 409 with the reason ("not in the recent list", "already live", "never live"). On success Render starts switching and SecVal restarts in about a minute.
3. Every attempt, allowed or refused, is written to the audit trail (`action: rollback`, target = deploy id).
4. Check: `GET /health` shows `measurement.commit` (first 12 characters of `RENDER_GIT_COMMIT`) and should match the commit you rolled back to once the restart finishes.

### B. From the Render dashboard (works when SecVal itself is down)
1. Open the service's Deploys page (`https://dashboard.render.com/web/<RENDER_SERVICE_ID>/deploys`; the id is `srv-db886qom7kps73derob0` per `.engineering/BLOCKERS.md`, which also records that the Render connector cannot open this account).
2. On an earlier deploy that was live, choose "Rollback" (or "Redeploy" a previous commit). Not verified live here: Render's button names may differ.
3. Check `/health` as in A4.

### Note on a bad commit
Rolling back does not remove the bad commit from `integration`; the next merge deploys it again unless it is reverted in git (a revert PR, which needs "ship it").

## 2. Restore the database from Litestream (point in time)

### What runs
- Build: `npm install && npm run build && bash scripts/get-litestream.sh` (downloads Litestream v0.3.13 into `./bin`; a failed download only skips backup).
- Start: `bash scripts/start.sh`. The store path is `SECVAL_DB_PATH` = `${DATA_DIR:-$PWD/data}/secval.sqlite`.
- If `LITESTREAM_BUCKET` is set and `./bin/litestream` exists: `litestream restore -config litestream.yml -if-db-not-exists -if-replica-exists $SECVAL_DB_PATH`. On success it sets `SECVAL_BACKUP_MODE=on` and runs `litestream replicate ... -exec "npx tsx server/index.ts"`. If the restore command fails (for example Backblaze unreachable) it sets `SECVAL_BACKUP_MODE=restore-failed` and runs WITHOUT replicating, so an empty store never overwrites the good backup. With no bucket it sets `off` and says "data resets when the free tier sleeps".
- Env var names (values live only in Render): `LITESTREAM_BUCKET`, `LITESTREAM_ENDPOINT`, `LITESTREAM_ACCESS_KEY_ID`, `LITESTREAM_SECRET_ACCESS_KEY`; `LITESTREAM_REGION` is derived from the endpoint unless set. Also `DATA_DIR` (optional), `SECVAL_DB_PATH` (set by start.sh).
- `litestream.yml`: one S3-compatible replica (Backblaze B2), path `secval`, `retention: 72h`, `retention-check-interval: 24h`, `snapshot-interval: 24h`.

### What 72h retention means
Litestream keeps a full snapshot daily plus the write-ahead log segments after it, and deletes anything older than 72 hours (checked once a day). You can restore to any moment inside the last 72 hours and nothing older. Data changed more than 3 days ago and then damaged cannot be recovered from Litestream. The config comment records that every restart starts a new "generation" and that more retention exhausted Backblaze's free daily list-call allowance on 20 Oct 2026, so do not raise it without checking that cost.

### What is lost on the free plan (no disk)
`render.yaml` attaches no disk (the disk lines are commented out), so the container filesystem is ephemeral and the store is wiped on every deploy, restart and free-tier sleep. Only what Litestream had already shipped to Backblaze survives. Losses to expect: writes made after the last shipped WAL segment (Litestream syncs about every second when running, so normally seconds, but not verified live), and everything if the bucket variables are missing or the bucket is unreachable at boot (mode `restore-failed` or `off`: that boot starts from an empty store and, for `restore-failed`, does not back up). If the app is in `restore-failed`, do NOT write data you care about; fix Backblaze access and redeploy so the next boot restores.

### Cold start
After sleep the container boots, `start.sh` restores the newest generation before the server starts, so the first request after sleep is slow (restore time plus boot). `keep-awake.yml` pings the service to avoid sleeping (CLAUDE.md section 7). Check `GET /health` `measurement.backup.mode` is `on` after any boot.

### Commands (run on a machine with the Litestream v0.3.13 binary and the four LITESTREAM_* variables exported from your own secret store; never print them)
Restore the newest state to a NEW file (never onto the live path):
`./bin/litestream restore -config litestream.yml -o /tmp/secval-restored.sqlite "$SECVAL_DB_PATH"`
Point in time (UTC, must be within the 72h window): add `-timestamp 2026-12-30T09:00:00Z`.
Specific generation (this is what the app's own drill does when it can read the generation name): add `-generation <16 hex characters>`; list with `./bin/litestream generations -config litestream.yml "$SECVAL_DB_PATH"`.
The flags `-timestamp`, `-generation`, `-o` come from Litestream v0.3 behaviour; the app's code shows `-config`, `-generation`, `-o`, `-if-db-not-exists`, `-if-replica-exists` in use. `-timestamp` is not exercised anywhere in this repo: not verified.

Check the restored file before trusting it (read-only; same checks as the drill):
`sqlite3 -readonly /tmp/secval-restored.sqlite "PRAGMA integrity_check; SELECT COUNT(*) FROM allowlist;"` expect `ok` and the allowlist count you expect. The app additionally verifies the audit hash chain (`checkStoreCopy` in `server/backup/drill.ts`).

Replacing the live store is a production data change: it needs Livio's written approval naming the target time. Steps once approved: engage the kill switch (section 5); take a fresh restore of the current state first as a safety copy; on Render, stop the service, remove the store file, set up so that `start.sh` restores (it only restores when the file does not exist). Point-in-time onto production through `start.sh` is NOT supported (it restores the latest); a point-in-time restore is done by writing the restored file to a safe place and then following the approved procedure. Not verified live.

### Second copy
CLAUDE.md (29 Dec 2026): backups go only to OneDrive, folder `CLAUDE WEEKLY B-UP`; Dropbox is discontinued. `docs/backup-second-copy.md` and `server/backup/{dropbox,secondCopy,...}.ts` describe the Dropbox copy and are obsolete under that rule (not extended, not deleted). No OneDrive code exists in `server/` or `scripts/` on this commit, so today the only automated database copy is Litestream to Backblaze. The "2 validated copies" requirement is therefore NOT met.

## 3. The restore drill

- Automatic: `startRestoreDrill` (`server/backup/drill.ts`) runs the first drill 5 minutes after boot and then whenever the last one is a day old (hourly check), only when `SECVAL_BACKUP_MODE=on`. It is a daily drill, not monthly.
- It restores the latest Backblaze copy into a temp file, opens it read-only, runs `PRAGMA integrity_check`, counts `allowlist` rows and verifies the audit hash chain, then deletes the temp file. It never touches the live store. The result is saved and written to the audit trail (`backup.restore_drill`).
- Monthly drill (a person, once a month, by first working day): log in, `POST /api/backup/drill` (409 "Backup is not running" if mode is not `on`), then read the answer and `GET /api/backup`.
- Reading `GET /api/backup`: `mode` (`on` / `restore-failed` / `off`); `lastDrill.ok`, `lastDrill.at` (ISO), `lastDrill.detail` ("Backup restored and checked" is a pass; "Restore failed: ..." or "Restored copy is damaged ..." or "audit trail fails its hash check" is a fail), `lastDrill.allowlistRows`; `healthy` is true only when mode is `on`, the last drill passed and is less than 2 days old. `secondCopy` is the obsolete Dropbox status.
- A failed monthly drill is a P0 data-protection defect: record it in `.engineering/BLOCKERS.md` and tell Livio.
- Record the monthly result in `.engineering/TESTS.md` (date as "03 Nov 2026", ok/detail, allowlistRows). The drill result itself is also in the public `/health` as `measurement.backup.lastDrillAt` / `lastDrillOk`.

## 4. Reading /health

`GET /health` is public and answers 200 while the server runs. Fields (from `server/app.ts` and `server/health/measurement.ts`):
- `ok`: always `true` when the server answers.
- `killSwitch`: `engaged` (no scan may start or continue) or `released`.
- `store`: last database integrity check: `ok`, `checkedAt` (ISO), `schemaVersion` (highest applied migration), `brokenLinks` (count of foreign-key problems). The check runs at start and daily.
- `measurement.commit`: first 12 characters of the live commit (`RENDER_GIT_COMMIT`), or `null`.
- `measurement.dbCheckTokenSet`: yes/no for `SECVAL_DBCHECK_TOKEN`; `qualityTokenApps`: app names that have a quality token (`SECVAL_QUALITY_TOKENS`), never values.
- `measurement.databases[]`: per proven host, `lastCheckAt` and `outcome` (`measured`, `refused`, `stale`, `bad-answer`, `unreachable`, `none`).
- `measurement.quality[]`: per app, `lastRunAt`.
- `measurement.backup`: `mode`, `lastDrillAt`, `lastDrillOk` (see section 3).
`GET /health/store` returns 200 when the database is intact and 503 when not (re-checks at most once a minute); use it for a monitor.
Trouble signs: `store.ok` false or `brokenLinks` > 0; `backup.mode` not `on`; `lastDrillOk` false or `lastDrillAt` older than 2 days; `killSwitch` engaged when you did not expect it; `commit` not the one you deployed.

## 5. Kill switch

- Engage: `POST /api/kill-switch/engage` with optional body `{"reason":"..."}` (login required). Effect: every new scan is denied by the policy engine ("kill switch is engaged") and running active scans abort at their next check ("kill switch engaged mid-scan"). Fail closed.
- Release: `POST /api/kill-switch/release`. Do this only after the cause is understood.
- Both are written to the audit trail (`kill_switch.engage`, `kill_switch.release`); the state is `GET /health` `killSwitch`. The state is stored in the database (`app_state`), so it survives restarts, and a restore from backup brings back the state as of the restore point: after any restore, check `/health` and re-engage if needed.
- Use it before a restore, before a rollback of a scanning change, and whenever a scan behaves unexpectedly.
