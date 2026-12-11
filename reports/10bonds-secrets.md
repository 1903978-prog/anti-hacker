# 10bonds: Secrets in Code (20/10/2026)

Scanned with gitleaks 8.21.2 plus a check for database links and key files. File names, lines and locations are kept out of this public repo (Livio, 11 Dec 2026). Checklist: reports/secrets-checklist.md.

| Area | Score | Why |
|---|---|---|
| Secrets in Code (passwords & keys) | ~90 (estimate) | 1 No secrets in code: 10/10 (all hits are fake test values); 2 History: 10/10 (same kind); 3 Ignored files: 10/10; 4 No key files ever added: 10/10; 5 From host settings: 10/10 (test links point at fake hosts); 6 No secrets in notes: 10/10; 7 Fake test values: 10/10; 8 Automatic scan: 0/10 (no secret scan on each change); 9 Leaked keys replaced: 10/10 (none leaked); 10 Workflows use GitHub secrets: 10/10 |

Findings: none real.
Next step to reach 100: add a gitleaks step to the CI.
