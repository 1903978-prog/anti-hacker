# BACKLOG — Secval
Authoritative task register. Status: BACKLOG, IN PROGRESS, IMPLEMENTED, TESTING, VERIFIED, READY FOR RELEASE REVIEW, RELEASED, BLOCKED, CANCELLED.
Verification: VERIFIED, PARTIAL, UNVERIFIED, FAILED, BLOCKED. Release approved: record the approval reference, or "no".
Only add tasks the user assigned. Each task also needs severity P0-P3, acceptance criteria, dependencies, PR and SHA in its detail section below.

| ID | Workstream | Title | Status | Verification | Release approved | Severity | PR | SHA |
|---|---|---|---|---|---|---|---|---|
| T-SECVAL-1 | Health | Database column measured (data quality + hourly structure check) | READY FOR RELEASE REVIEW | VERIFIED | No (draft only, D-002) | P2 | #48 | a61fea5 |
| T-SECVAL-3 | Quality | EEES v1.0: standard, 30-criteria registry, scoring engine, evidence registry, ESII, dashboard tab, collector, per-app integration notes | IMPLEMENTED | PARTIAL | No (draft only, D-002) | P2 | see PR | see PR |
| T-SECVAL-2 | Health | Database relationship coverage: A-E standard, register, metrics A-E, DB links tab, required-FK score rule, migration 7 | IMPLEMENTED | PARTIAL | No (draft only) | P1 | stacked on #50 | see PR |
| T-SECVAL-4 | Lenovo | Lenovo chat page (/chat.html, POST /api/lenovo/chat): streamed answers, qwen3:8b + keep_alive, policy-gated, capped, nothing stored on the server | RELEASED (code only; whole-reply fix PR #90 open) | PARTIAL: a real Lenovo answer through production is NOT verified | Yes: Livio 'Approve c1caea8' (11 Dec 2026) for #88; earlier PRs merged by Livio | P2 | #83, #84, #88, #89 (merged); #90 open | adaa2e9, 3627cf1, 962cc4e, 40e5c79 |

## Task details
### T-SECVAL-4 Lenovo chat (updated 11 Dec 2026)
- Merged into integration: #83 chat page (adaa2e9, 10 Dec 2026); #84 login with OLLAMA_AUTH_BEARER (3627cf1, 10 Dec); #88 policy gate allowing only the owner-configured endpoint (962cc4e, 11 Dec, Owner-Approval 'Approve c1caea8'); #89 short secret-free error reason shown in chat (40e5c79, 11 Dec).
- Open: #90 whole-reply fix (branch claude/chat-whole-reply, head 58d1812), awaiting merge.
- Verification: PARTIAL. Unit tests for the touched modules passed in each PR. NOT verified: a real qwen3:8b answer through the production page (Render to the Lenovo via the Tailscale funnel). The last reported gateway check returned {"error":"unauthorised"} for an unauthenticated request, which only shows the gateway is up.
- Acceptance: one real chat answer from production, observed by a session or by Livio.

### Other work released since 04 Dec 2026 (all merged into integration; Verification PARTIAL unless stated in TESTS.md)
| PR | Merge SHA | Merged | What |
|---|---|---|---|
| #75 | 4ba4a8e | 04 Dec 2026 | Lenovo health check tests the download block without naming a model (c413a8b) |
| #76 | 02e2818 | 04 Dec 2026 | Merge of the same health-check change |
| #78 | c1b65ba | Dec 2026 | Rate limit keys on the rightmost public address (0e14327) |
| #80 | ae1a4db | Dec 2026 | Scans left running by a crash are marked aborted at startup |
| #81 | 3f2a47c | Dec 2026 | Two scan-rule false positives; DB check token only to public addresses |
| #82 | 2c755e6 | Dec 2026 | dbarch score: unverified checks no longer count as verified |
| #85 | 573c428 | 11 Dec 2026 | Silent buttons, bad requests answer 4xx, EEES workflow input |
| #86 | 252bf4c | 11 Dec 2026 | escH quote escaping, secrets reports without locations, email and live-check rules |
| #87 | 5d8d0e1 | 11 Dec 2026 | CI runs real-Postgres tests; branch-cleanup lists in .engineering/branch-cleanup-2026-12-11 (deleting branches is Livio's action, run delete.sh without --go first) |
Merge dates for #75-#82 are not re-verified here; SHAs are from git log.

### Update 31 Dec 2026 (S5 runbook worker; appended, earlier rows unchanged)
- T-SECVAL-4: #90 (whole-reply fix) and #91 are merged per the task brief (not re-verified against GitHub here); the "#90 open" text in the table above is stale. Verification stays PARTIAL: a real Lenovo answer through production is still not observed.
- Backup second copy: Dropbox code and docs (`server/backup/dropbox*.ts`, `secondCopy.ts`, `docs/backup-second-copy.md`) are obsolete under the 29 Dec 2026 OneDrive-only rule (commit d585a64). Not deleted. A OneDrive copy (folder `CLAUDE WEEKLY B-UP`) does not exist in code yet; before switching Dropbox off, the OneDrive copy must cover it. Status BACKLOG, needs Livio's decision on how it is built.
- New docs: `docs/runbook.md` (rollback, restore, drill, /health, kill switch) and `.engineering/dossier-bundle-b-2026-12-31.md` (NO-GO).
