#!/usr/bin/env bash
# tools/harness-v2/run-engine-assets.sh HOST_HIT RESOURCES_HIT EXT_HIT BUILD_SS_BUILD PLUGINS_HIT
# tools/harness-v2/run-engine-assets.sh --keys [LOCK_FILE] [EXT_LIST] [PREFIX_FILE] [PLUGINS_DIR]
# Extracts host, resources, builtin plugins, and external engine assets when R2 caches miss,
# or emits scoped hashes (fl, ext, host_plugins) for GitHub Actions cache keys.
set -euo pipefail

if [ "${1:-}" = "--keys" ]; then
  lock_file=${2:-ci/artifacts.lock}
  ext_list=${3:-ci/external-installers.txt}
  prefix_file=${4:-ci/plugin-builtin-prefixes.txt}
  plugins_dir=${5:-lift/plugins}
  [ -f "$lock_file" ] || { echo "run-engine-assets: missing lock file $lock_file" >&2; exit 1; }
  [ -s "$ext_list" ] || { echo "run-engine-assets: missing or empty external list $ext_list" >&2; exit 1; }
  [ -s "$prefix_file" ] || { echo "run-engine-assets: missing or empty prefix file $prefix_file" >&2; exit 1; }
  fl_rows=$(awk -F'\t' '
    { sub(/\r$/, "") }
    !/^#/ && $1 ~ /^installers\/flstudio_/ {
      if (NF < 4 || $2 == "" || $3 == "" || $4 == "") { err = 1; exit 1 }
      print $1 "\t" $2 "\t" $3 "\t" $4
      c++
    }
    END { exit (err || c == 0) }
  ' "$lock_file") || {
    echo "run-engine-assets: missing or malformed FL installer row in $lock_file" >&2
    exit 1
  }
  ext_rows=$(awk -F'\t' -v extf="$ext_list" '
    { sub(/\r$/, "") }
    FILENAME == extf {
      if ($0 != "" && !/^#/) want[$0] = 1
      next
    }
    !/^#/ && ($1 in want) {
      if (NF < 4 || $2 == "" || $3 == "" || $4 == "") { err = 1; exit 1 }
      print $1 "\t" $2 "\t" $3 "\t" $4
      seen[$1] = 1
    }
    END {
      if (err) exit 1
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
  plugin_tsvs=()
  if [ -d "$plugins_dir" ]; then
    while IFS= read -r -d '' f; do
      [ -s "$f" ] || { echo "run-engine-assets: empty plugin manifest $f" >&2; exit 1; }
      plugin_tsvs+=("$f")
    done < <(find "$plugins_dir" -mindepth 2 -maxdepth 2 -name plugin.tsv -type f -print0 | LC_ALL=C sort -z)
  fi
  host_plugin_rows=""
  if [ "${#plugin_tsvs[@]}" -gt 0 ]; then
    host_plugin_rows=$(awk -F'\t' -v pfile="$prefix_file" '
      { sub(/\r$/, "") }
      FILENAME == pfile {
        if ($0 != "" && !/^#/) {
          p = tolower($0)
          if (substr(p, length(p), 1) == "\\") prefixes[++np] = p
          else exact[p] = 1
        }
        next
      }
      FNR == 1 {
        if (in_plugins && !seen_header) { err = 1; exit 1 }
        in_plugins = 1
        seen_header = 0
      }
      /^[[:space:]]*$/ || /^#/ { next }
      !seen_header {
        if ($1 != "key" || $2 != "guest" || NF < 4) { err = 1; exit 1 }
        seen_header = 1
        next
      }
      {
        if (NF < 4 || $1 == "" || $2 == "" || $4 == "") { err = 1; exit 1 }
        g = tolower($2)
        covered = (g in exact)
        for (i = 1; !covered && i <= np; i++) {
          if (index(g, prefixes[i]) == 1) covered = 1
        }
        if (!covered) print $1 "\t" $2 "\t" $4
      }
      END { if (err || (in_plugins && !seen_header)) exit 1 }
    ' "$prefix_file" "${plugin_tsvs[@]}" | LC_ALL=C sort) || {
      echo "run-engine-assets: malformed plugin.tsv under $plugins_dir" >&2
      exit 1
    }
  fi
  printf 'fl=%s\n' "$(printf '%s\n' "$fl_rows" | sha256sum | cut -d' ' -f1)"
  printf 'ext=%s\n' "$(printf '%s\n' "$ext_rows" | sha256sum | cut -d' ' -f1)"
  if [ -n "$host_plugin_rows" ]; then
    printf 'host_plugins=%s\n' "$(printf '%s\n' "$host_plugin_rows" | sha256sum | cut -d' ' -f1)"
  else
    printf 'host_plugins=%s\n' "$(printf '' | sha256sum | cut -d' ' -f1)"
  fi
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
