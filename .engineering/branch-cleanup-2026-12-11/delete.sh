#!/usr/bin/env bash
# Deletes verified-redundant branches. Needs: gh (logged in as the repo owner), python3.
# Dry run by default. Real run: ./delete.sh --go
# A branch is deleted only if it still points at the commit that was checked on 11 Dec 2026.
set -u
GO=${1:-}; cd "$(dirname "$0")"
for r in compplan lm-op-model nexus-eendigo; do
  python3 - "$r" "$GO" <<'PY'
import json,subprocess,sys
r,go=sys.argv[1],sys.argv[2]=="--go"
done=skip=0
for n,sha in json.load(open(f"{r}.delete.json")):
    ref=f"repos/1903978-prog/{r}/git/ref/heads/{n}"
    cur=subprocess.run(["gh","api",ref,"--jq",".object.sha"],capture_output=True,text=True).stdout.strip()
    if cur!=sha: skip+=1; continue
    if go: subprocess.run(["gh","api","-X","DELETE",f"repos/1903978-prog/{r}/git/refs/heads/{n}"],capture_output=True)
    done+=1
print(r,"would delete" if not go else "deleted",done,"skipped (moved or already gone)",skip)
PY
done
