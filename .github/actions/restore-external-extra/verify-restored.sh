#!/usr/bin/env bash
# restore-external-extra: fail-closed verify every requested external-extra cache group is declared in
# ci/external-extra.tsv and present on disk with at least one non-empty verified *.meta.txt marker.
# usage: verify-restored.sh [EXTRA_ROOT] [MANIFEST]
# env: REQ_GROUPS (comma-separated requested group names)
[ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}${ACTIONS_ID_TOKEN_REQUEST_URL+x}" ] \
  || exec env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL bash --noprofile --norc -eo pipefail "$0" "$@"
set -euo pipefail

root=${1:-lift/out-app/external-extra}
manifest=${2:-ci/external-extra.tsv}

[ ! -L "$root" ] || { echo "::error::restore-external-extra: symlinked $root rejected" >&2; exit 1; }
[ -f "$manifest" ] && [ ! -L "$manifest" ] || {
  echo "::error::restore-external-extra: missing or symlinked manifest $manifest" >&2
  exit 1
}

manifest_groups=$(awk -F'\t' '
  { sub(/\r$/, "") }
  $0 == "" || /^#/ { next }
  {
    if (NF != 5 || $5 == "") { err = 1; exit 1 }
    if ($1 !~ /^[a-z0-9][a-z0-9-]*$/ || ($1 in seen_slug)) { err = 1; exit 1 }
    seen_slug[$1] = 1
    g = $2
    if (g !~ /^[a-z0-9][a-z0-9-]*$/ || g == "any") { err = 1; exit 1 }
    if ($3 !~ /^installers\// || index($3, "..") > 0 || substr($3, length($3), 1) == "/") { err = 1; exit 1 }
    base = $3
    sub(/^.*\//, "", base)
    if (base == "" || base == "." || base == ".." || (base in seen_base)) { err = 1; exit 1 }
    seen_base[base] = 1
    if ($4 !~ /^[1-9][0-9]*$/) { err = 1; exit 1 }
    norm = g
    gsub(/-/, "_", norm)
    if ((norm in norm_owner) && norm_owner[norm] != g) { err = 1; exit 1 }
    norm_owner[norm] = g
    if (!(g in seen)) {
      seen[g] = 1
      order[++count] = g
    }
  }
  END {
    if (err || count == 0) exit 1
    for (i = 1; i <= count; i++) print order[i]
  }
' "$manifest") || {
  echo "::error::restore-external-extra: malformed or empty manifest $manifest" >&2
  exit 1
}

declare -A declared=()
while IFS= read -r g; do
  [ -n "$g" ] && declared["$g"]=1
done <<< "$manifest_groups"

[ "${#declared[@]}" -gt 0 ] || {
  echo "::error::restore-external-extra: no valid group rows in $manifest" >&2
  exit 1
}

checked=0
IFS=',' read -r -a req_groups <<< "${REQ_GROUPS:-}"
for g in "${req_groups[@]}"; do
  [ -n "$g" ] || continue
  if ! [[ "$g" =~ ^[a-z0-9][a-z0-9-]*$ ]] || [ -z "${declared[$g]:-}" ]; then
    echo "::error::restore-external-extra: undeclared or invalid group '$g' (not in $manifest)" >&2
    exit 1
  fi
  d="$root/$g"
  [ ! -L "$d" ] || { echo "::error::restore-external-extra: symlinked $d rejected" >&2; exit 1; }
  if [ ! -d "$d" ]; then
    echo "::error::restore-external-extra: exact-key cache miss for $d (read-only worker cannot fetch R2_ARTIFACT)" >&2
    exit 1
  fi
  has_meta=0
  for mf in "$d"/*.meta.txt; do
    if [ -f "$mf" ] && [ ! -L "$mf" ] && [ -s "$mf" ]; then
      has_meta=1
      break
    fi
  done
  if [ "$has_meta" -ne 1 ]; then
    echo "::error::restore-external-extra: exact-key cache miss for $d (read-only worker cannot fetch R2_ARTIFACT)" >&2
    exit 1
  fi
  checked=$((checked + 1))
done

if [ "$checked" -eq 0 ]; then
  echo "::error::restore-external-extra: no external-extra groups requested in REQ_GROUPS" >&2
  exit 1
fi
