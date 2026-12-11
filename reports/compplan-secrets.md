# compplan: Secrets in Code (20/10/2026)

Scanned with gitleaks 8.21.2 plus a check for database links and key files. File names, lines and locations are kept out of this public repo (Livio, 11 Dec 2026). Checklist: reports/secrets-checklist.md.

| Area | Score | Why |
|---|---|---|
| Secrets in Code (passwords & keys) | ~75 (estimate) | 1 No secrets in code: 5/10 (one software licence key is in the code; the other hits are not secrets); 2 History: 5/10 (the same licence key is in the history); 3 Ignored files: 10/10; 4 No key files ever added: 10/10; 5 From host settings: 10/10; 6 No secrets in notes: 10/10; 7 Fake test values: 10/10; 8 Automatic scan: 0/10; 9 Leaked keys replaced: 5/10 (licence key not replaced); 10 Workflows use GitHub secrets: 10/10 |

Findings:
- Real: one software licence key (a licence, not a login to data), in the code and in history. It gives no access to compplan's data.
Steps for Livio (not done by Claude): ask the vendor for a new licence key if the repo will ever be public; Claude can then move the key into a Render setting.
