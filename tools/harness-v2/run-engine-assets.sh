#!/usr/bin/env bash
# tools/harness-v2/run-engine-assets.sh --extract-only HOST_HIT RESOURCES_HIT EXT_HIT BUILD_SS_BUILD PLUGINS_HIT
# tools/harness-v2/run-engine-assets.sh --keys [LOCK_FILE] [EXT_LIST] [PREFIX_FILE] [PLUGINS_DIR]
# Unified verified-asset extraction contract (C-01 / C-19 / L-103):
# All private R2 downloads & primary ci/artifacts.lock SHA-256 verification occur upstream in isolated
# R2-credentialed steps (setup-engine-assets / setup-dependabot-engine) BEFORE any PR build/extraction code.
# --extract-only scrubs any residual R2/AWS credentials, performs defense-in-depth size+SHA-256 verification
# on pre-verified FL_INSTALLER_FILE and VERIFIED_EXT_DIR against LOCK_FILE / EXT_LIST, and runs ss-build &
# extract-resources.sh completely offline with a restricted local aws copy shim (zero R2 downloads).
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

if [ "${1:-}" != "--extract-only" ]; then
  echo "run-engine-assets: usage: run-engine-assets.sh --keys [...] | --extract-only HOST_HIT RES_HIT EXT_HIT BUILD_SS PLUGINS_HIT (legacy R2 download mode removed per L-103)" >&2
  exit 2
fi
shift

host_hit=${1:-}
res_hit=${2:-}
ext_hit=${3:-}
build_ss=${4:-0}
plugins_hit=${5?plugins_hit required}

if [ "$host_hit" = "true" ] && [ "$res_hit" = "true" ] && [ "$ext_hit" = "true" ] && [ "$plugins_hit" = "true" ]; then
  exit 0
fi

scrub_r2_creds() {
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN R2_ARTIFACT_ACCESS_KEY_ID R2_ARTIFACT_SECRET_ACCESS_KEY
  local _r2_var
  for _r2_var in $(compgen -e | grep -E '^(AWS|R2_ARTIFACT)_' || true); do
    unset "$_r2_var"
  done
}
scrub_r2_creds

script_dir=$(cd "$(dirname "$0")" && pwd)
trusted_root=${TRUSTED_ROOT:-$(cd "$script_dir/../.." && pwd)}
lock_file=${LOCK_FILE:-$trusted_root/ci/artifacts.lock}
ext_list=${EXT_LIST:-$trusted_root/ci/external-installers.txt}
[ -f "$lock_file" ] || { echo "run-engine-assets: missing lock file $lock_file" >&2; exit 1; }

verify_locked_file() {
  local key=$1 file=$2 lock_row lock_size lock_sha256 lock_etag local_size computed_sha256
  [ -f "$file" ] && [ ! -L "$file" ] || { echo "run-engine-assets: missing or symlinked file for $key: $file" >&2; return 1; }
  lock_row=$(awk -F'\t' -v k="$key" '{ sub(/\r$/, "") } !/^#/ && NF >= 4 && $1 == k { print $2 "\t" $3 "\t" $4; exit }' "$lock_file")
  [ -n "$lock_row" ] || { echo "run-engine-assets: missing $lock_file entry for $key" >&2; return 1; }
  IFS=$'\t' read -r lock_size lock_sha256 lock_etag <<<"$lock_row"
  [[ "$lock_size" =~ ^[1-9][0-9]*$ ]] && [[ "$lock_sha256" =~ ^[0-9a-f]{64}$ ]] && [ -n "$lock_etag" ] || {
    echo "run-engine-assets: malformed $lock_file entry for $key" >&2
    return 1
  }
  local_size=$(stat -c %s "$file")
  [ "$local_size" = "$lock_size" ] || {
    echo "run-engine-assets: size mismatch for $key: local=$local_size lock=$lock_size" >&2
    return 1
  }
  computed_sha256=$(sha256sum "$file" | awk '{print $1}')
  [ "$computed_sha256" = "$lock_sha256" ] || {
    echo "run-engine-assets: sha256 mismatch for $key: computed=$computed_sha256 lock=$lock_sha256" >&2
    return 1
  }
  echo "run-engine-assets: verified $key ($local_size B, sha256=$computed_sha256)"
}

# Phase 1: Defense-in-depth lock verification of pre-verified staged installers (zero R2 downloads).
need_fl=0
if [ "$host_hit" != "true" ] || [ "$res_hit" != "true" ] || [ "$plugins_hit" != "true" ]; then
  need_fl=1
fi
src=""
fl_key=""
if [ "$res_hit" != "true" ] || [ "$plugins_hit" != "true" ]; then
  src=${SRC:?SRC required}
elif [ "$need_fl" -eq 1 ]; then
  src=${SRC:-s3://signature-studio-artifacts/installers/flstudio_win64_26.1.7.5653.exe}
fi

: "${RUNNER_TEMP:?RUNNER_TEMP required}"
shim_dir="$RUNNER_TEMP/local-aws-shim"
trap 'rm -rf "$shim_dir"' EXIT

fl_file=${FL_INSTALLER_FILE:-}
ext_dir=${VERIFIED_EXT_DIR:-lift/out-app/external}
if [ "$need_fl" -eq 1 ]; then
  [ -n "$fl_file" ] || { echo "run-engine-assets: --extract-only requires pre-verified FL_INSTALLER_FILE" >&2; exit 1; }
  fl_key=${src#s3://}
  fl_key=${fl_key#*/}
  verify_locked_file "$fl_key" "$fl_file"
fi
if [ "$ext_hit" != "true" ] || [ "$host_hit" != "true" ]; then
  [ -s "$ext_list" ] || { echo "run-engine-assets: missing external installer list $ext_list" >&2; exit 1; }
  mkdir -p lift/out-app/external
  while IFS= read -r ext_key; do
    ext_key=${ext_key%$'\r'}
    [ -n "$ext_key" ] || continue
    case "$ext_key" in \#*) continue ;; esac
    [[ "$ext_key" == installers/* ]] && [[ "$ext_key" != *".."* ]] && [[ "$ext_key" != */ ]] || {
      echo "run-engine-assets: invalid external installer key: $ext_key" >&2
      exit 1
    }
    ext_src="$ext_dir/${ext_key##*/}"
    ext_dst="lift/out-app/external/${ext_key##*/}"
    verify_locked_file "$ext_key" "$ext_src"
    [ "$ext_src" -ef "$ext_dst" ] || cp -f "$ext_src" "$ext_dst"
  done < "$ext_list"
fi

# Phase 2: Secret-free build & extraction using pre-verified local installers only.
if [ "$build_ss" = "1" ] && { [ "$host_hit" != "true" ] || [ "$ext_hit" != "true" ]; }; then
  cargo build --release --locked --manifest-path lift/Cargo.toml -p ss-build
fi

if [ "$host_hit" != "true" ] || [ "$ext_hit" != "true" ]; then
  mkdir -p "$shim_dir"
  cat > "$shim_dir/aws" <<'SHIM'
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" = "s3" ] && [ "${2:-}" = "cp" ] && [ -n "${3:-}" ] && [ -n "${4:-}" ] && [ "$#" -eq 4 ]; then
  src_file=""
  lock_key=""
  if [ -n "${VERIFIED_FL_SRC:-}" ] && [ "$3" = "$VERIFIED_FL_SRC" ]; then
    src_file=${VERIFIED_FL_FILE:?}
    lock_key=${VERIFIED_FL_KEY:?}
  elif [[ "$3" == s3://signature-studio-artifacts/installers/* ]]; then
    lock_key=${3#s3://signature-studio-artifacts/}
    [[ "$lock_key" != *".."* ]] && [[ "$lock_key" != */ ]] || { echo "run-engine-assets: invalid key $lock_key" >&2; exit 1; }
    grep -Fxq "$lock_key" "${VERIFIED_EXT_LIST:?}" || { echo "run-engine-assets: unlisted external key $lock_key" >&2; exit 1; }
    src_file="${VERIFIED_EXT_DIR:?}/${lock_key##*/}"
  fi
  if [ -n "$src_file" ] && [ -n "$lock_key" ]; then
    [ -f "$src_file" ] && [ ! -L "$src_file" ] || { echo "run-engine-assets: missing or symlinked installer $src_file" >&2; exit 1; }
    lock_row=$(awk -F'\t' -v k="$lock_key" '{ sub(/\r$/, "") } !/^#/ && NF >= 4 && $1 == k { print $2 "\t" $3 "\t" $4; exit }' "${VERIFIED_LOCK_FILE:?}")
    [ -n "$lock_row" ] || { echo "run-engine-assets: missing lock entry for $lock_key" >&2; exit 1; }
    IFS=$'\t' read -r lock_size lock_sha256 _ <<<"$lock_row"
    local_size=$(stat -c %s "$src_file")
    [ "$local_size" = "$lock_size" ] || { echo "run-engine-assets: pre-link size mismatch for $lock_key: local=$local_size lock=$lock_size" >&2; exit 1; }
    computed_sha256=$(sha256sum "$src_file" | awk '{print $1}')
    [ "$computed_sha256" = "$lock_sha256" ] || { echo "run-engine-assets: pre-link sha256 mismatch for $lock_key: computed=$computed_sha256 lock=$lock_sha256" >&2; exit 1; }
    mkdir -p "$(dirname "$4")"
    [ "$src_file" -ef "$4" ] || cp -f "$src_file" "$4"
    exit 0
  fi
fi
echo "run-engine-assets: disallowed aws call during secret-free extraction: $*" >&2
exit 1
SHIM
  chmod 0755 "$shim_dir/aws"
fi

if [ "$host_hit" != "true" ]; then
  PATH="$shim_dir:$PATH" VERIFIED_FL_SRC="$src" VERIFIED_FL_FILE="$fl_file" VERIFIED_FL_KEY="$fl_key" VERIFIED_EXT_DIR="$ext_dir" VERIFIED_EXT_LIST="$ext_list" VERIFIED_LOCK_FILE="$lock_file" lift/target/release/ss-build extract
fi

if [ "$res_hit" != "true" ] || [ "$plugins_hit" != "true" ]; then
  FL_INSTALLER_FILE="$fl_file" bash "$script_dir/extract-resources.sh" "$src" "$res_hit" "$plugins_hit" "$lock_file"
fi

if [ "$ext_hit" != "true" ]; then
  while IFS= read -r ext_key; do
    ext_key=${ext_key%$'\r'}
    [ -n "$ext_key" ] || continue
    case "$ext_key" in \#*) continue ;; esac
    verify_locked_file "$ext_key" "$ext_dir/${ext_key##*/}"
  done < "$ext_list"
  PATH="$shim_dir:$PATH" VERIFIED_FL_SRC="$src" VERIFIED_FL_FILE="$fl_file" VERIFIED_FL_KEY="$fl_key" VERIFIED_EXT_DIR="$ext_dir" VERIFIED_EXT_LIST="$ext_list" VERIFIED_LOCK_FILE="$lock_file" lift/target/release/ss-build external
fi
rm -rf "$shim_dir"
