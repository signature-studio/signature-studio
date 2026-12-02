#!/usr/bin/env bash
# tools/harness-v2/extract-resources.sh SRC_S3_URI RES_HIT PLUGINS_HIT
# Downloads installer from private artifacts bucket once and extracts missing resources and/or builtin plugins.
set -euo pipefail

src=${1:?SRC_S3_URI required}
res_hit=${2?RES_HIT required}
plugins_hit=${3?PLUGINS_HIT required}
if [ "$res_hit" = "true" ] && [ "$plugins_hit" = "true" ]; then
  exit 0
fi
: "${RUNNER_TEMP:?RUNNER_TEMP required}"
trap 'rm -f "$RUNNER_TEMP/i.exe"' EXIT
aws s3 cp "$src" "$RUNNER_TEMP/i.exe"
if [ "$res_hit" != "true" ]; then
  mapfile -t p < ci/resources-prefixes.txt
  node tools/installer-extract.mjs "$RUNNER_TEMP/i.exe" lift/out-app/host-extra/resources "${p[@]}"
fi
if [ "$plugins_hit" != "true" ]; then
  mapfile -t pp < ci/plugin-builtin-prefixes.txt
  node tools/installer-extract.mjs "$RUNNER_TEMP/i.exe" lift/out-app/host-extra/plugins "${pp[@]}"
fi
