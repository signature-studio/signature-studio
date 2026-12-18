#!/usr/bin/env bash
# setup-engine-toolchain: place builtin plugin DLLs & data from host-extra/plugins using place-plugin-dlls.mjs from the pinned
# trusted SHA (digest re-verified against steps.trusted place_sha).
# env: TRUSTED_SHA, EXP_PLACE, RUNNER_TEMP
set -euo pipefail
ref="${TRUSTED_SHA:-}"
exp_place="${EXP_PLACE:-}"
[[ "$ref" =~ ^[0-9a-f]{40}$ ]] && [[ "$exp_place" =~ ^[0-9a-f]{64}$ ]] || { echo "setup-engine-toolchain: invalid pinned trusted ref" >&2; exit 1; }
tm="$RUNNER_TEMP/trusted-main-place"
trap 'bash tools/harness/setup-trusted-ref.sh cleanup "$tm"' EXIT
bash tools/harness/setup-trusted-ref.sh create "$tm" --ref "$ref" >/dev/null
[ "$(sha256sum "$tm/tools/place-plugin-dlls.mjs" | awk '{print $1}')" = "$exp_place" ] \
  || { echo "setup-engine-toolchain: trusted place-plugin-dlls.mjs digest mismatch" >&2; exit 1; }
test -d lift/out-app/host-extra/plugins && node "$tm/tools/place-plugin-dlls.mjs" --root "$PWD" --strict
