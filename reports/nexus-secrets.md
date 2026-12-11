# nexus: Secrets in Code (20/10/2026)

Scanned with gitleaks 8.21.2 plus a check for database links and key files. File names, lines and locations are kept out of this public repo (Livio, 11 Dec 2026). Checklist: reports/secrets-checklist.md.

| Area | Score | Why |
|---|---|---|
| Secrets in Code (passwords & keys) | ~75 (estimate) | 1 No secrets in code: 10/10 (hits are fake test values and setting names); 2 History: 0/10 (an admin login token is in the history of the private repo, removed from the code the next day); 3 Ignored files: 10/10; 4 No key files ever added: 10/10; 5 From host settings: 10/10; 6 No secrets in notes: 5/10 (the token above was in a notes file; now blocked by .gitignore); 7 Fake test values: 10/10; 8 Automatic scan: 10/10; 9 Leaked keys replaced: 0/10 (not verified that the login-signing secret was changed afterwards); 10 Workflows use GitHub secrets: 10/10 |

Findings:
- Real: an admin login token in old history. It only works while nexus still signs logins with the same secret and the token has not expired. Not verified either way.
Steps for Livio (not done by Claude): replace nexus' login-signing secret and the admin password in Fly settings, which makes the old token useless. Score then -> ~90. Removing it from history would need a history rewrite (only with Livio's yes).
