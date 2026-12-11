# Branch cleanup lists, 11 Dec 2026
Branches judged redundant in compplan (943), lm-op-model (292), nexus-eendigo (447). Each entry is [branch, commit].
Redundant = tip is already inside the default branch, or tip is exactly the head of a merged PR.
Kept: default/protected, open-PR heads and bases, archive/backup/release/governance names, anything not proven integrated, anything changed in the last 24 h.
Cloud sessions cannot delete branches (proxy blocks it); run `delete.sh` on a machine logged in as the owner. Run without `--go` first.
