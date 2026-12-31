# Release dossier — SecVal — bundle-b-2026-12-31
Commit SHA: b85a7b7   Branch: claude/bundle-b (local only, not pushed)   PR: none   Prepared: 31 Dec 2026

Commits in the candidate (git log origin/integration..claude/bundle-b, local ref, not re-fetched): 8da6287 Migration 10 (audit/uptime indexes, allowlist and severity rules, db_checks append-only); b30d2ae dates shown as 03 Nov 2026, unlabeled inputs labelled; 83f2a80 audit trail tamper evidence (hash-chain anchors, integrity check, restore-drill verification); b85a7b7 register audit_anchors table, table counts (20 tables). Diffstat vs the local origin/integration ref: 13 files, 331 insertions, 19 deletions.

| # | Gate | Result | Evidence |
|---|---|---|---|
| 1 | Correct scope | UNVERIFIED | The four commits above are the observed content. No written scope statement from Livio for this bundle exists in this repo; the parent session's mandate (maturity work to 9.5) is the only scope source and is not a release scope. |
| 2 | Exact commit SHA | PASS | b85a7b7 is HEAD of claude/bundle-b (git log in this worktree, 31 Dec 2026). |
| 3 | No unapproved bundled changes | UNVERIFIED | Four commits are bundled (above); no approval for any of them is recorded in RELEASES.md or DECISIONS.md. Bundling is by design here, so this stays open until Livio approves this exact set. |
| 4 | Relevant automated tests pass | PASS (reported, not re-run by this worker) | Per the parent session: `npm run verify` passed on b85a7b7 (type check, lint, 668 tests, page check). This worker did not run it (no node_modules in the worktree; rule: do not run verify). |
| 5 | Independent regression review | UNVERIFIED | No independent AI review marker on b85a7b7 is recorded. |
| 6 | Security assessment | PARTIAL | The change adds tamper evidence to the audit trail (hash-chain anchors) and a trigger-protected db_checks table; no security review document for this candidate exists. No open P0 security defect is known from this worker's reading, but none was assessed. |
| 7 | Database migration assessment | PARTIAL | Migration 10 (server/migrations.ts) is additive (indexes, rules, append-only triggers); test/migrations.test.ts gained 50 lines and passed in the parent's verify. Not assessed: behaviour on the real production store (size, existing rows that might violate the new rules), nor rollback of a migrated store by an older build. |
| 8 | UI / browser validation | PARTIAL | The page check inside verify passed per the parent session (light and dark per CLAUDE.md rule 4); no manual browser review recorded. |
| 9 | Environment compatibility | UNVERIFIED | Nothing was run on Render or against the Backblaze copy; render.yaml was not changed by this bundle (not in the observed commits' stat, not re-diffed here). |
| 10 | Rollback documented | PASS | docs/runbook.md section 1 (Render dashboard redeploy; GET /api/deploys and POST /api/rollback, read from server/deploy/rollback.ts and server/app.ts). Never exercised live: not verified. |
| 11 | Post-deploy monitoring plan | PARTIAL | Plan written in the runbook (section 4): check /health commit, store.ok, brokenLinks, backup.mode and lastDrillOk; /health/store for a monitor. No new monitor is created (rule 5 of this task). Not executed. |
| 12 | Explicit written release approval | UNVERIFIED | None exists. Required: Livio's "ship it" for any push or PR (CLAUDE.md section 4 rule 2) and `approve <SHA>` for deploy (rule 8). |

Open P0/P1 defects (from .engineering/BLOCKERS.md and this review): no P0/P1 task is recorded against this candidate. Open blockers that affect release confidence: the 2-validated-copies backup requirement is not met (Dropbox discontinued 29 Dec 2026, OneDrive copy not implemented); production restore drill result not observed this session; Lenovo chat unverified in production (T-SECVAL-4).
Rollback steps: docs/runbook.md section 1. Code rollback does not undo data; the store is restored separately (section 2).
Monitoring plan: after any deploy, read GET /health (commit equals the released SHA, store.ok true, brokenLinks 0, killSwitch as expected, backup.mode on) and GET /api/backup (healthy true); repeat after the next daily drill. GET /health/store for a monitor. No new infrastructure.
Decision: NO-GO. Reason: gates 1, 3, 5, 9 and 12 are UNVERIFIED and gates 6, 7, 8, 11 are only PARTIAL. Needed before GO: Livio's written scope confirmation, an independent review marker on b85a7b7, the migration assessment on a copy of the real store, and his explicit "ship it" plus `approve b85a7b7` (or the successor SHA).
