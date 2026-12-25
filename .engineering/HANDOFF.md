# HANDOFF — exact recovery instructions
1. Run `python3 scripts/aeos/aeos.py resume`.
2. Compare the checkpoint SHA with `git log -1`.
3. Continue with the checkpoint's "Next task". Do not restart a broad audit.

Update 11 Dec 2026 (manual, docs only): integration head was 40e5c79 with #83-#89 merged; #90 (chat whole-reply fix) open; the 04 Dec next-task list is done or superseded (#78 merged as c1b65ba). Next: merge #90 on Livio's word, verify one real Lenovo chat answer in production (NOT verified), Livio runs branch cleanup. See BACKLOG T-SECVAL-4 and BLOCKERS.

Overwritten by `aeos.py checkpoint`:

<!-- CHECKPOINT:BEGIN -->
- Time: 2026-12-04 08:48 UTC
- Repo: 1903978-prog/anti-hacker
- Branch: claude/proxy-trust-fix
- SHA: 0e14327
- Task done: 04 Dec audit + fixes: 7 fixes live (SecVal 02e2818); lm-op-model backup catch-up starts merged (3982e8b); proxy-trust correction in draft PR #78 (head 0e14327)
- Next task: Fri 11 Dec: (1) PR #78: check CI, then ask Livio's button to merge (protected file app.ts, needs Owner-Approval line), confirm /health commit. (2) Read Mon 07 Dec backup check result (scheduled 15:30 UTC) and decide: Dropbox permission tick vs weekly check task. (3) Check nexus-eendigo, lm-op-model, 10bonds for the same proxy/hostname gaps (compplan already fine). (4) Finish audit: dbarch, quality/eees, scan rule logic. (5) Cleanup: stale running scans, deliveryExtras escH.
- Changes: SecVal PRs #75 #76 merged; #77 incident closed with Livio's confirmation; lm-op-model PR #1023 merged; PR #78 open draft; .engineering/AUDIT-2026-12-04.md
- Tests run: npm run verify exit 0 on 0e14327: 622 passed, 6 skipped, page check passed
- Result: PARTIAL: #78 not merged, not verified live
- Blockers: Dropbox files.content.read permission (Livio, deprioritised); Render account access; SRD-001 activation. No approval pending except merge of #78 (button not yet shown)
- Approvals held: Livio button approvals: merge 5d2d167 (#75), merge c413a8b (#76), close #77, lm-op-model backup schedule PR #1023. None open.
- Release restrictions: HOLD (CLAUDE.md rule 2): no PR, no push to a remote, no deploy unless Livio writes the exact words 'ship it'; until then commit locally only; HOLD: warn Livio before any action that spends GitHub Actions minutes or Render compute; HOLD: run `npm run verify` before every push; never push red or unrun; Safety layer (policy engine, allowlist, kill switch, audit trail) can never be bypassed; Lenovo: only qwen3:8b with keep_alive
<!-- CHECKPOINT:END -->
