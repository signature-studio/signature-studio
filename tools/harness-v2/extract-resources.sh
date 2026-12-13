#!/usr/bin/env bash
# tools/harness-v2/extract-resources.sh SRC_S3_URI RES_HIT PLUGINS_HIT [LOCK_FILE]
# Downloads installer from private artifacts bucket once (or reuses pre-verified FL_INSTALLER_FILE),
# verifies exact byte size and SHA-256 against ci/artifacts.lock (C-19), scrubs R2/AWS credentials (C-01),
# and extracts:
#  - lift/out-app/host-extra/resources: Section 0 $INSTDIR tree via --all + machine-derived RESIDUALS.tsv (L-127 Stage 1)
#  - lift/out-app/host-extra/plugins: lifted built-in plugin DLLs/binaries only (ci/plugin-builtin-prefixes.txt)
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
src=${1:?SRC_S3_URI required}
res_hit=${2?RES_HIT required}
plugins_hit=${3?PLUGINS_HIT required}
lock_file=${4:-$script_dir/../../ci/artifacts.lock}
if [ "$res_hit" = "true" ] && [ "$plugins_hit" = "true" ]; then
  exit 0
fi
: "${RUNNER_TEMP:?RUNNER_TEMP required}"
[ -f "$lock_file" ] || { echo "extract-resources: missing lock file $lock_file" >&2; exit 1; }

key=${src#s3://}
key=${key#*/}
lock_row=$(awk -F'\t' -v k="$key" '{ sub(/\r$/, "") } !/^#/ && NF >= 4 && $1 == k { print $2 "\t" $3 "\t" $4; exit }' "$lock_file")
if [ -z "$lock_row" ]; then
  echo "extract-resources: missing $lock_file entry for $key; refusing unverified installer" >&2
  exit 1
fi
IFS=$'\t' read -r lock_size lock_sha256 lock_etag <<<"$lock_row"
[[ "$lock_size" =~ ^[1-9][0-9]*$ ]] && [[ "$lock_sha256" =~ ^[0-9a-f]{64}$ ]] && [ -n "$lock_etag" ] || {
  echo "extract-resources: malformed $lock_file entry for $key" >&2
  exit 1
}

trap 'rm -f "$RUNNER_TEMP/i.exe"' EXIT
if [ -n "${FL_INSTALLER_FILE:-}" ]; then
  [ -f "$FL_INSTALLER_FILE" ] && [ ! -L "$FL_INSTALLER_FILE" ] || {
    echo "extract-resources: missing or symlinked FL_INSTALLER_FILE: $FL_INSTALLER_FILE" >&2
    exit 1
  }
  [ "$FL_INSTALLER_FILE" -ef "$RUNNER_TEMP/i.exe" ] || cp -f "$FL_INSTALLER_FILE" "$RUNNER_TEMP/i.exe"
elif [ -n "${AWS_ACCESS_KEY_ID:-}" ] && [ -n "${AWS_SECRET_ACCESS_KEY:-}" ]; then
  aws s3 cp "$src" "$RUNNER_TEMP/i.exe"
else
  echo "extract-resources: FL_INSTALLER_FILE is unset and AWS credentials are absent; refusing unauthenticated download" >&2
  exit 1
fi

unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN R2_ARTIFACT_ACCESS_KEY_ID R2_ARTIFACT_SECRET_ACCESS_KEY
for _r2_var in $(compgen -e | grep -E '^(AWS|R2_ARTIFACT)_' || true); do
  unset "$_r2_var"
done
unset _r2_var

local_size=$(stat -c %s "$RUNNER_TEMP/i.exe")
if [ "$local_size" != "$lock_size" ]; then
  echo "extract-resources: installer size mismatch for $key: local=$local_size lock=$lock_size" >&2
  exit 1
fi
computed_sha256=$(sha256sum "$RUNNER_TEMP/i.exe" | awk '{print $1}')
if [ "$computed_sha256" != "$lock_sha256" ]; then
  echo "extract-resources: installer sha256 mismatch for $key: computed=$computed_sha256 lock=$lock_sha256" >&2
  exit 1
fi
echo "extract-resources: verified $key ($local_size B, sha256=$computed_sha256)"

if [ "$res_hit" != "true" ]; then
  node tools/installer-extract.mjs "$RUNNER_TEMP/i.exe" lift/out-app/host-extra/resources --all
fi
if [ "$plugins_hit" != "true" ]; then
  mapfile -t pp < ci/plugin-builtin-prefixes.txt
  node tools/installer-extract.mjs "$RUNNER_TEMP/i.exe" lift/out-app/host-extra/plugins "${pp[@]}"
fi
