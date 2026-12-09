#!/usr/bin/env bash
# tools/harness-v2/run-engine-assets.sh HOST_HIT RESOURCES_HIT EXT_HIT BUILD_SS_BUILD PLUGINS_HIT
# tools/harness-v2/run-engine-assets.sh --keys [LOCK_FILE] [EXT_LIST]
# Extracts host, resources, builtin plugins, and external engine assets when R2 caches miss,
# or emits scoped lock hashes (fl=<sha256>, ext=<sha256>) for GitHub Actions cache keys.
set -euo pipefail

if [ "${1:-}" = "--keys" ]; then
  lock_file=${2:-ci/artifacts.lock}
  ext_list=${3:-ci/external-installers.txt}
  [ -f "$lock_file" ] || { echo "run-engine-assets: missing lock file $lock_file" >&2; exit 1; }
  [ -f "$ext_list" ] || { echo "run-engine-assets: missing external list $ext_list" >&2; exit 1; }
  fl_rows=$(awk -F'\t' '
    { sub(/\r$/, "") }
    !/^#/ && $1 ~ /^installers\/flstudio_/ {
      if (NF < 4 || $2 == "" || $3 == "" || $4 == "") exit 1
      print $1 "\t" $2 "\t" $3 "\t" $4
      c++
    }
    END { exit (c == 0) }
  ' "$lock_file") || {
    echo "run-engine-assets: missing or malformed FL installer row in $lock_file" >&2
    exit 1
  }
  ext_rows=$(awk -F'\t' '
    { sub(/\r$/, "") }
    NR == FNR {
      if ($0 != "" && !/^#/) want[$0] = 1
      next
    }
    !/^#/ && ($1 in want) {
      if (NF < 4 || $2 == "" || $3 == "" || $4 == "") exit 1
      print $1 "\t" $2 "\t" $3 "\t" $4
      seen[$1] = 1
    }
    END {
      n = 0
      for (k in want) {
        if (!(k in seen)) exit 1
        n++
      }
      exit (n == 0)
    }
  ' "$ext_list" "$lock_file") || {
    echo "run-engine-assets: missing or malformed external-installers entry in $lock_file" >&2
    exit 1
  }
  printf 'fl=%s\n' "$(printf '%s\n' "$fl_rows" | sha256sum | cut -d' ' -f1)"
  printf 'ext=%s\n' "$(printf '%s\n' "$ext_rows" | sha256sum | cut -d' ' -f1)"
  exit 0
fi

host_hit=${1:-}
res_hit=${2:-}
ext_hit=${3:-}
build_ss=${4:-0}
plugins_hit=${5?plugins_hit required}

if [ "$build_ss" = "1" ] && { [ "$host_hit" != "true" ] || [ "$ext_hit" != "true" ]; }; then
  cargo build --release --locked --manifest-path lift/Cargo.toml -p ss-build
fi
[ "$host_hit" = "true" ] || lift/target/release/ss-build extract
if [ "$res_hit" != "true" ] || [ "$plugins_hit" != "true" ]; then
  src=${SRC:?SRC required}
  bash tools/harness-v2/extract-resources.sh "$src" "$res_hit" "$plugins_hit"
fi
[ "$ext_hit" = "true" ] || lift/target/release/ss-build external
