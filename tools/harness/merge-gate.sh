#!/usr/bin/env bash
# tools/harness/merge-gate.sh NAME REQUIRED FIRST [RESULT...]
# Evaluates a ruleset-required "Merge Gate (*)" check (ci.yml) from upstream job results.
#   FIRST     must be `success` (Tier-0 for app-ci, scope detection for engine-build).
#   REQUIRED  `true`  -> every RESULT must be `success`.
#             other   -> every RESULT must be `success` or `skipped` (out of scope / deferred).
set -euo pipefail
[ "$#" -ge 3 ] || { echo "usage: merge-gate.sh NAME REQUIRED FIRST [RESULT...]" >&2; exit 2; }
name=$1 required=$2 first=$3
shift 3
echo "merge-gate($name): first=$first required=$required results=$*"
[ "$first" = "success" ] || { echo "merge-gate($name): first job is '$first'" >&2; exit 1; }
for r in "$@"; do
  if [ "$required" = "true" ]; then
    [ "$r" = "success" ] || { echo "merge-gate($name): required job is '$r'" >&2; exit 1; }
  else
    case "$r" in success | skipped) ;; *) echo "merge-gate($name): job is '$r'" >&2; exit 1 ;; esac
  fi
done
