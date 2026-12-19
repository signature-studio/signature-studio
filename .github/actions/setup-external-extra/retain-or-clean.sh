#!/usr/bin/env bash
# setup-external-extra: fail-closed verify every required external-extra group is present on disk
# with verified *.meta.txt markers, and remove all unrequested group dirs to preserve runner disk budget.
# usage: retain-or-clean.sh [EXTRA_ROOT]
# env: NEED_SMALL, NEED_MASSIVE_XL, NEED_KILOHEARTS, NEED_BUNDLES, NEED_SOFTUBE (true|false)
set -euo pipefail

root=${1:-lift/out-app/external-extra}
[ ! -L "$root" ] || { echo "::error::setup-external-extra: symlinked $root rejected" >&2; exit 1; }

kept=0
for p in \
  "small:${NEED_SMALL:-false}" \
  "massive-xl:${NEED_MASSIVE_XL:-false}" \
  "kilohearts:${NEED_KILOHEARTS:-false}" \
  "bundles:${NEED_BUNDLES:-false}" \
  "softube:${NEED_SOFTUBE:-false}"; do
  g="${p%%:*}"
  need="${p#*:}"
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
    kept=$((kept + 1))
  else
    rm -rf "$d"
  fi
done

if [ "$kept" -eq 0 ]; then
  rm -rf "$root"
fi
