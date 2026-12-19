#!/usr/bin/env bash
# setup-external-extra: resolve which external-extra cache groups are referenced by lift/plugins/*/plugin.tsv
# by joining (sha256, size) from plugin.tsv against inputs/external-plugins.tsv and ci/external-extra.tsv.
# usage: needed-groups.sh [MANIFEST] [EXT_PLUGINS_TSV] [PLUGINS_DIR]
# outputs (stdout): need_small, need_massive_xl, need_kilohearts, need_bundles, need_softube, need_any (true|false)
set -euo pipefail

manifest=${1:-ci/external-extra.tsv}
ext_plugins=${2:-inputs/external-plugins.tsv}
plugins_dir=${3:-lift/plugins}

[ -f "$manifest" ] && [ ! -L "$manifest" ] || { echo "setup-external-extra: missing or symlinked manifest $manifest" >&2; exit 1; }
[ ! -L "$ext_plugins" ] || { echo "setup-external-extra: symlinked external-plugins manifest rejected: $ext_plugins" >&2; exit 1; }
[ ! -L "$plugins_dir" ] || { echo "setup-external-extra: symlinked plugins dir rejected: $plugins_dir" >&2; exit 1; }

plugin_tsvs=()
if [ -d "$plugins_dir" ]; then
  for dir in "$plugins_dir"/*; do
    [ -e "$dir" ] || [ -L "$dir" ] || continue
    [ ! -L "$dir" ] || { echo "setup-external-extra: symlinked plugin dir rejected: $dir" >&2; exit 1; }
    [ -d "$dir" ] || continue
    f="$dir/plugin.tsv"
    [ ! -L "$f" ] || { echo "setup-external-extra: symlinked plugin.tsv rejected: $f" >&2; exit 1; }
    [ -f "$f" ] && plugin_tsvs+=("$f")
  done
fi

if [ ! -f "$ext_plugins" ] || [ "${#plugin_tsvs[@]}" -eq 0 ]; then
  printf 'need_small=false\nneed_massive_xl=false\nneed_kilohearts=false\nneed_bundles=false\nneed_softube=false\nneed_any=false\n'
  exit 0
fi

awk -F'\t' -v mf="$manifest" -v ep="$ext_plugins" '
  { sub(/\r$/, "") }
  FILENAME == mf {
    if ($0 == "" || /^#/) next
    if (NF != 5) next
    if ($2 !~ /^(small|massive-xl|kilohearts|bundles|softube)$/) next
    base = $3
    sub(/^.*\//, "", base)
    if (base != "") {
      inst_group[base] = $2
      inst_count++
    }
    next
  }
  FILENAME == ep {
    if (FNR == 1 || $0 == "" || /^#/) next
    if (NF < 10) next
    g = inst_group[$2]
    if (g == "") next
    sha = tolower($10)
    sz = $5
    if (length(sha) == 64 && sha ~ /^[0-9a-f]+$/ && sz ~ /^[1-9][0-9]*$/) {
      k = sha "\t" sz
      if (!(k in pair_groups)) pair_groups[k] = g
      else if (index("," pair_groups[k] ",", "," g ",") == 0) pair_groups[k] = pair_groups[k] "," g
    }
    next
  }
  {
    if ($0 == "" || /^[[:space:]]*$/ || /^#/) next
    if ($1 == "key" && $2 == "guest") next
    if (NF < 5) next
    k = tolower($4) "\t" $5
    if (k in pair_groups) {
      n = split(pair_groups[k], gs, ",")
      for (i = 1; i <= n; i++) need[gs[i]] = 1
    }
  }
  END {
    if (inst_count == 0) {
      print "setup-external-extra: no valid group rows in manifest" > "/dev/stderr"
      exit 1
    }
    any = 0
    split("small massive-xl kilohearts bundles softube", all, " ")
    for (i = 1; i <= 5; i++) {
      g = all[i]
      out = g
      gsub(/-/, "_", out)
      if (need[g]) {
        printf "need_%s=true\n", out
        any = 1
      } else {
        printf "need_%s=false\n", out
      }
    }
    printf "need_any=%s\n", (any ? "true" : "false")
  }
' "$manifest" "$ext_plugins" "${plugin_tsvs[@]}"
