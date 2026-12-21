#!/usr/bin/env bash
# setup-engine-toolchain: verify staged installers (size + SHA-256) against the pinned trusted lock files, then run
# secret-free PR-tree extraction.
# env: TRUSTED_SHA, EXP_LOCK, EXP_EXT, HIT_HOST, HIT_RES, HIT_PLUGINS, HIT_EXT (from $GITHUB_ENV), RUNNER_TEMP
set -euo pipefail
va="$RUNNER_TEMP/verified-assets"
ref="${TRUSTED_SHA:-}"
exp_lock="${EXP_LOCK:-}"
exp_ext="${EXP_EXT:-}"
[[ "$ref" =~ ^[0-9a-f]{40}$ ]] && [[ "$exp_lock" =~ ^[0-9a-f]{64}$ ]] && [[ "$exp_ext" =~ ^[0-9a-f]{64}$ ]] \
  || { echo "setup-engine-toolchain: invalid pinned trusted ref" >&2; exit 1; }
tm="$RUNNER_TEMP/trusted-main-extract"
trap 'rm -rf "$va" lift/out-app/external-extra lift/out-app/external-vst3; bash tools/harness/setup-trusted-ref.sh cleanup "$tm"' EXIT
bash tools/harness/setup-trusted-ref.sh create "$tm" --ref "$ref" >/dev/null
[ "$(sha256sum "$tm/ci/artifacts.lock" | awk '{print $1}')" = "$exp_lock" ] \
  || { echo "setup-engine-toolchain: trusted artifacts.lock digest mismatch" >&2; exit 1; }
[ "$(sha256sum "$tm/ci/external-installers.txt" | awk '{print $1}')" = "$exp_ext" ] \
  || { echo "setup-engine-toolchain: trusted external-installers.txt digest mismatch" >&2; exit 1; }
vf() {
  local k=$1 f=$2 r sz sh _ ls cs
  [ -f "$f" ] && [ ! -L "$f" ] || return 1
  r=$(awk -F'\t' -v k="$k" '{sub(/\r$/,"")} !/^#/&&NF>=4&&$1==k{print $2"\t"$3"\t"$4;exit}' "$tm/ci/artifacts.lock")
  [ -n "$r" ] || return 1
  IFS=$'\t' read -r sz sh _ <<<"$r"
  [[ "$sz" =~ ^[1-9][0-9]*$ ]] && [[ "$sh" =~ ^[0-9a-f]{64}$ ]] || return 1
  ls=$(stat -c %s "$f")
  cs=$(sha256sum "$f" | awk '{print $1}')
  [ "$ls" = "$sz" ] && [ "$cs" = "$sh" ]
}
fk=installers/flstudio_win64_26.1.7.5653.exe
if [ "${HIT_HOST:-false}" != "true" ] || [ "${HIT_RES:-false}" != "true" ] || [ "${HIT_PLUGINS:-false}" != "true" ]; then
  vf "$fk" "$va/host-installer.exe" || { echo "setup-engine-toolchain: failed inline lock verify $fk" >&2; exit 1; }
fi
if [ "${HIT_EXT:-false}" != "true" ] || [ "${HIT_HOST:-false}" != "true" ]; then
  while IFS= read -r k; do
    k=${k%$'\r'}
    [ -n "$k" ] || continue
    case "$k" in \#*) continue ;; esac
    [[ "$k" == installers/* && "$k" != *".."* && "$k" != */ ]] || { echo "setup-engine-toolchain: invalid key $k" >&2; exit 1; }
    vf "$k" "$va/external/${k##*/}" || { echo "setup-engine-toolchain: failed inline lock verify $k" >&2; exit 1; }
  done < "$tm/ci/external-installers.txt"
fi
# run-engine-assets.sh and extract-resources.sh are C-03 locked and hashed into the 5 asset cache keys, so running PR-tree
# extraction secret-free validates harness edits pre-merge while non-editing PRs hit origin/main caches.
LOCK_FILE="$tm/ci/artifacts.lock" EXT_LIST="$tm/ci/external-installers.txt" FL_INSTALLER_FILE="$va/host-installer.exe" \
  VERIFIED_EXT_DIR="$va/external" SRC="s3://signature-studio-artifacts/$fk" \
  bash tools/harness/run-engine-assets.sh --extract-only "${HIT_HOST:-false}" "${HIT_RES:-false}" "${HIT_EXT:-false}" 0 "${HIT_PLUGINS:-false}"
if [ ! -s lift/out-app/host/extract-manifest.sha256 ]; then
  echo "setup-engine-toolchain: missing lift/out-app/host/extract-manifest.sha256 after extraction" >&2
  exit 1
fi
