# BACKLOG — Secval
Authoritative task register. Status: BACKLOG, IN PROGRESS, IMPLEMENTED, TESTING, VERIFIED, READY FOR RELEASE REVIEW, RELEASED, BLOCKED, CANCELLED.
Verification: VERIFIED, PARTIAL, UNVERIFIED, FAILED, BLOCKED. Release approved: record the approval reference, or "no".
Only add tasks the user assigned. Each task also needs severity P0-P3, acceptance criteria, dependencies, PR and SHA in its detail section below.

| ID | Workstream | Title | Status | Verification | Release approved | Severity | PR | SHA |
|---|---|---|---|---|---|---|---|---|
| T-SECVAL-1 | Health | Database column measured (data quality + hourly structure check) | READY FOR RELEASE REVIEW | VERIFIED | No (draft only, D-002) | P2 | #48 | a61fea5 |
| T-SECVAL-3 | Quality | EEES v1.0: standard, 30-criteria registry, scoring engine, evidence registry, ESII, dashboard tab, collector, per-app integration notes | IMPLEMENTED | PARTIAL | No (draft only, D-002) | P2 | see PR | see PR |
| T-SECVAL-2 | Health | Database relationship coverage: A-E standard, register, metrics A-E, DB links tab, required-FK score rule, migration 7 | IMPLEMENTED | PARTIAL | No (draft only) | P1 | stacked on #50 | see PR |

## Task details
(none yet)
| T-SECVAL-4 | Lenovo | Lenovo chat page (/chat.html, POST /api/lenovo/chat): streamed answers, qwen3:8b + keep_alive, policy-gated, capped, nothing stored on the server | TESTING | PARTIAL | No (local commit only, awaiting "ship it") | P2 | none yet | see git log |
