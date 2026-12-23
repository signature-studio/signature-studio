#!/usr/bin/env bash
# setup-external-extra: fail-closed verify every required external-extra group is present on disk
# with verified *.meta.txt markers, and remove all unrequested group dirs to preserve runner disk budget.
# Groups are discovered dynamically from EXTRA_GROUPS env (emitted by extra-keys.sh from the trusted ref)
# or from an explicit CLI MANIFEST argument. Fails closed if neither is supplied so CI never falls back to
# an untrusted workspace manifest.
# usage: retain-or-clean.sh [EXTRA_ROOT] [MANIFEST]
# env: EXTRA_GROUPS (required in CI; comma-separated group list), NEED_<GROUP_UPPER> (true|false) per declared group
set -euo pipefail

action_dir=$(cd "$(dirname "$0")" && pwd)
root=${1:-lift/out-app/external-extra}
manifest=${2:-}
[ ! -L "$root" ] || { echo "::error::setup-external-extra: symlinked $root rejected" >&2; exit 1; }

groups=()
if [ -n "${EXTRA_GROUPS:-}" ]; then
  if [[ "$EXTRA_GROUPS" == ,* ]] || [[ "$EXTRA_GROUPS" == *, ]] || [[ "$EXTRA_GROUPS" == *,,* ]]; then
    echo "::error::setup-external-extra: malformed empty entry in EXTRA_GROUPS" >&2
    exit 1
  fi
  declare -A seen_group=()
  declare -A seen_norm=()
  IFS=',' read -r -a raw_groups <<< "$EXTRA_GROUPS"
  for g in "${raw_groups[@]}"; do
    [[ "$g" =~ ^[a-z0-9][a-z0-9-]*$ ]] && [ "$g" != "any" ] || {
      echo "::error::setup-external-extra: invalid group '$g' in EXTRA_GROUPS" >&2
      exit 1
    }
    norm=${g//-/_}
    if [ -n "${seen_group[$g]:-}" ] || [ -n "${seen_norm[$norm]:-}" ]; then
      echo "::error::setup-external-extra: duplicate or colliding group '$g' in EXTRA_GROUPS" >&2
      exit 1
    fi
    seen_group["$g"]=1
    seen_norm["$norm"]=1
    groups+=("$g")
  done
elif [ -n "$manifest" ]; then
  manifest_groups=$(bash "$action_dir/manifest-groups.sh" "$manifest")
  [ -n "$manifest_groups" ] || { echo "::error::setup-external-extra: no groups declared" >&2; exit 1; }
  mapfile -t groups <<< "$manifest_groups"
else
  echo "::error::setup-external-extra: EXTRA_GROUPS is empty and no explicit manifest argument was provided (fail-closed)" >&2
  exit 1
fi

[ "${#groups[@]}" -gt 0 ] || { echo "::error::setup-external-extra: no groups declared" >&2; exit 1; }

declare -A kept_groups=()
kept=0
for g in "${groups[@]}"; do
  need_var="NEED_$(printf '%s' "$g" | LC_ALL=C tr 'a-z-' 'A-Z_')"
  need="${!need_var:-false}"
  d="$root/$g"
  [ ! -L "$d" ] || { echo "::error::setup-external-extra: symlinked $d rejected" >&2; exit 1; }
  if [ "$need" = "true" ]; then
    if [ ! -d "$d" ]; then
      echo "::error::setup-external-extra: required group $d missing after restore/warm" >&2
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
      echo "::error::setup-external-extra: required group $d missing verified *.meta.txt after restore/warm" >&2
      exit 1
    fi
    echo "setup-external-extra: retaining required group $d for ss-build extract"
    kept_groups["$g"]=1
    kept=$((kept + 1))
  else
    rm -rf "$d"
  fi
done

if [ "$kept" -eq 0 ]; then
  rm -rf "$root"
elif [ -d "$root" ]; then
  for entry in "$root"/* "$root"/.[!.]* "$root"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    base=$(basename "$entry")
    [ -n "${kept_groups[$base]:-}" ] || rm -rf "$entry"
  done
fi
