#!/usr/bin/env bash
# guard/flags.sh BASE [HEAD] : Harness V2 flag & protected-deletion guard.
# 1) Rejects newly added opt-in/opt-out flags in app/src, lift/runtime, lift/crates, lift/harness (L-002).
# 2) Uses --diff-filter=AMD (not AM) to also catch deletions of protected OPFS/guard/gating-test invariants.
base=${1:?usage: guard/flags.sh BASE [HEAD]}; head=${2:-HEAD}
re='getenv[[:space:]]*\(|^[[:space:]]*#[[:space:]]*(ifdef|ifndef)|^[[:space:]]*#[[:space:]]*if[[:space:]]+(!?defined|[A-Z_]+)|URLSearchParams|searchParams\.get|process\.env\.'
diff=$(git diff --unified=0 --diff-filter=AMD "$base" "$head" -- app/src lift/runtime lift/crates lift/harness) || { echo "flags: git diff が失敗した: $base $head" >&2; exit 1; }
printf '%s\n' "$diff" | awk '/^\+\+\+ /{f=substr($2,3)} /^@@/{split($3,a,","); l=substr(a[1],2)+0; next} /^\+[^+]/{print f ":" l ":" substr($0,2); l++}' \
  | grep -E -- "$re" | cut -d: -f1,2 | sed 's/^/newflag\t/'
c=$(printf '%s\n' "$diff" | grep -E '^\+[^+]' | grep -cE -- "$re" || true)
# Check protected deletions (OPFS file explorer, guards, perf-gate, gating smoke/regression tests; memory.ts/storage-gate.ts/mount.ts were retired per L-103/L-106)
del_files=$(git diff --name-only --diff-filter=D "$base" "$head" -- app/src/files ':(exclude)app/src/files/memory.ts' ':(exclude)app/src/files/storage-gate.ts' ':(exclude)app/src/files/mount.ts' guard tools/perf-gate tools/e2e/scenarios/smoke tools/e2e/scenarios/regression tools/e2e/judge.jq) || { echo "flags: git diff(D) が失敗した: $base $head" >&2; exit 1; }
d=0
if [ -n "$del_files" ]; then
  while IFS= read -r df; do
    [ -n "$df" ] || continue
    printf 'deleted_protected\t%s\n' "$df"
    d=$((d + 1))
  done <<<"$del_files"
fi
[ "${c:-0}" -eq 0 ] && [ "$d" -eq 0 ]
