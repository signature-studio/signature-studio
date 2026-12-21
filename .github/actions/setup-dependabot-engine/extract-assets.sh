#!/usr/bin/env bash
# setup-dependabot-engine: extract verified engine assets with ZERO R2 credentials, executing run-engine-assets.sh from the
# pinned trusted SHA after re-verifying its digest (and the lock/harness digests) against lock-keys outputs.
# env: TRUSTED_SHA, EXP_LOCK, EXP_EXT, EXP_ASSETS, EXP_RES, HOST_HIT, RES_HIT, PLUGINS_HIT, EXT_HIT, RUNNER_TEMP
set -euo pipefail
va="$RUNNER_TEMP/verified-assets"
ref="${TRUSTED_SHA:-}"
exp_lock="${EXP_LOCK:-}"
exp_ext="${EXP_EXT:-}"
exp_assets="${EXP_ASSETS:-}"
exp_res="${EXP_RES:-}"
[[ "$ref" =~ ^[0-9a-f]{40}$ ]] && [[ "$exp_lock" =~ ^[0-9a-f]{64}$ ]] && [[ "$exp_ext" =~ ^[0-9a-f]{64}$ ]] \
  && [[ "$exp_assets" =~ ^[0-9a-f]{64}$ ]] && [[ "$exp_res" =~ ^[0-9a-f]{64}$ ]] \
  || { echo "setup-dependabot-engine: invalid pinned trusted ref" >&2; exit 1; }
tm="$RUNNER_TEMP/trusted-main-dep-extract"
trap 'rm -rf "$va"; bash tools/harness/setup-trusted-ref.sh cleanup "$tm"' EXIT
bash tools/harness/setup-trusted-ref.sh create "$tm" --ref "$ref" >/dev/null
[ "$(sha256sum "$tm/ci/artifacts.lock" | cut -d' ' -f1)" = "$exp_lock" ] \
  && [ "$(sha256sum "$tm/ci/external-installers.txt" | cut -d' ' -f1)" = "$exp_ext" ] \
  && [ "$(sha256sum "$tm/tools/harness/run-engine-assets.sh" | cut -d' ' -f1)" = "$exp_assets" ] \
  && [ "$(sha256sum "$tm/tools/harness/extract-resources.sh" | cut -d' ' -f1)" = "$exp_res" ] \
  || { echo "setup-dependabot-engine: trusted extract digest mismatch" >&2; exit 1; }
LOCK_FILE="$tm/ci/artifacts.lock" EXT_LIST="$tm/ci/external-installers.txt" FL_INSTALLER_FILE="$va/host-installer.exe" \
  VERIFIED_EXT_DIR="$va/external" SRC=s3://signature-studio-artifacts/installers/flstudio_win64_26.1.7.5653.exe \
  bash "$tm/tools/harness/run-engine-assets.sh" --extract-only "${HOST_HIT:-}" "${RES_HIT:-}" "${EXT_HIT:-}" 1 "${PLUGINS_HIT:-}"
if [ ! -s lift/out-app/host/extract-manifest.sha256 ]; then
  echo "setup-dependabot-engine: missing lift/out-app/host/extract-manifest.sha256 after extraction" >&2
  exit 1
fi
