#!/usr/bin/env bash
# setup-external-extra: parse and validate ordered unique cache groups from ci/external-extra.tsv column 2.
# usage: manifest-groups.sh [MANIFEST]
# outputs (stdout): one validated group name per line, preserving manifest declaration order.
set -euo pipefail

manifest=${1:-ci/external-extra.tsv}
[ -f "$manifest" ] && [ ! -L "$manifest" ] || {
  echo "setup-external-extra: missing or symlinked manifest $manifest" >&2
  exit 1
}

awk -F'\t' '
  { sub(/\r$/, "") }
  $0 == "" || /^#/ { next }
  {
    if (NF != 5 || $5 == "") {
      print "setup-external-extra: malformed row in manifest (expected 5 TAB fields)" > "/dev/stderr"
      err = 1
      exit 1
    }
    if ($1 !~ /^[a-z0-9][a-z0-9-]*$/ || ($1 in seen_slug)) {
      printf "setup-external-extra: invalid or duplicate slug in manifest: %s\n", $1 > "/dev/stderr"
      err = 1
      exit 1
    }
    seen_slug[$1] = 1
    g = $2
    if (g !~ /^[a-z0-9][a-z0-9-]*$/ || g == "any") {
      printf "setup-external-extra: invalid group name in manifest: %s\n", g > "/dev/stderr"
      err = 1
      exit 1
    }
    if ($3 !~ /^installers\// || index($3, "..") > 0 || substr($3, length($3), 1) == "/") {
      printf "setup-external-extra: invalid r2_key in manifest: %s\n", $3 > "/dev/stderr"
      err = 1
      exit 1
    }
    base = $3
    sub(/^.*\//, "", base)
    if (base == "" || base == "." || base == ".." || (base in seen_base)) {
      printf "setup-external-extra: invalid or duplicate r2_key basename in manifest: %s\n", $3 > "/dev/stderr"
      err = 1
      exit 1
    }
    seen_base[base] = 1
    if ($4 !~ /^[1-9][0-9]*$/) {
      printf "setup-external-extra: invalid size_bytes in manifest: %s\n", $4 > "/dev/stderr"
      err = 1
      exit 1
    }
    norm = g
    gsub(/-/, "_", norm)
    if ((norm in norm_owner) && norm_owner[norm] != g) {
      printf "setup-external-extra: group key collision (%s vs %s)\n", norm_owner[norm], g > "/dev/stderr"
      err = 1
      exit 1
    }
    norm_owner[norm] = g
    if (!(g in seen)) {
      seen[g] = 1
      order[++count] = g
    }
  }
  END {
    if (err) exit 1
    if (count == 0) {
      print "setup-external-extra: no valid group rows in manifest" > "/dev/stderr"
      exit 1
    }
    for (i = 1; i <= count; i++) print order[i]
  }
' "$manifest"
