#!/usr/bin/env bash
# guard/flags.sh BASE [HEAD] : Harness V2 flag & protected-deletion guard.
# 1) Rejects net-new opt-in/opt-out flags in app/src, lift/runtime, lift/crates, lift/harness (L-002),
#    while permitting pure net-zero in-place/rename identifier migrations (e.g. FLE_* -> SS_*).
# 2) Uses --diff-filter=AMD (not AM) to also catch deletions of protected OPFS/guard/gating-test invariants.
base=${1:?usage: guard/flags.sh BASE [HEAD]}; head=${2:-HEAD}
sgit() { GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 git -c diff.noprefix=false -c diff.mnemonicPrefix=false -c diff.renames=false -c core.quotePath=false -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null "$@"; }
diff=$(sgit diff --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ --no-renames --unified=0 --diff-filter=AMD "$base" "$head" -- app/src lift/runtime lift/crates lift/harness) || { echo "flags: git diff が失敗した: $base $head" >&2; exit 1; }
cats=(
  'getenv[[:space:]]*\('
  '^[[:space:]]*#[[:space:]]*(ifdef|ifndef)|^[[:space:]]*#[[:space:]]*if[[:space:]]+(!?defined|[A-Z_]+)'
  'URLSearchParams|searchParams\.get'
  'process\.env\.'
)
c=0
for re in "${cats[@]}"; do
  add=$(printf '%s\n' "$diff" | grep -E '^\+[^+]' | sed 's/^+//' | grep -cE -- "$re" || true)
  rem=$(printf '%s\n' "$diff" | grep -E '^-[^-]' | sed 's/^-//' | grep -cE -- "$re" || true)
  if [ "${add:-0}" -gt "${rem:-0}" ]; then
    printf '%s\n' "$diff" | awk '/^\+\+\+ /{f=substr($2,3)} /^@@/{split($3,a,","); l=substr(a[1],2)+0; next} /^\+[^+]/{print f ":" l ":" substr($0,2); l++}' \
      | awk -F: -v re="$re" '{body=substr($0, length($1)+length($2)+3); if (body ~ re) print "newflag\t" $1 ":" $2}'
    c=$((c + add - rem))
  fi
done
# Check protected deletions (OPFS file explorer, guards, perf-gate, gating smoke/regression tests; memory.ts/storage-gate.ts/mount.ts were retired per L-103/L-106)
del_files=$(sgit diff --no-ext-diff --no-textconv --no-renames --name-only --diff-filter=D "$base" "$head" -- app/src/files ':(exclude)app/src/files/memory.ts' ':(exclude)app/src/files/storage-gate.ts' ':(exclude)app/src/files/mount.ts' guard tools/perf-gate tools/e2e/scenarios/smoke tools/e2e/scenarios/regression tools/e2e/judge.jq) || { echo "flags: git diff(D) が失敗した: $base $head" >&2; exit 1; }
d=0
if [ -n "$del_files" ]; then
  while IFS= read -r df; do
    [ -n "$df" ] || continue
    printf 'deleted_protected\t%s\n' "$df"
    d=$((d + 1))
  done <<<"$del_files"
fi
[ "${c:-0}" -eq 0 ] && [ "$d" -eq 0 ]
