#!/usr/bin/env bash
# tools/harness-v2/extract-resources.sh SRC_S3_URI
# Downloads installer from private artifacts bucket and extracts extra resources.
set -euo pipefail

src=${1:?SRC_S3_URI required}
: "${RUNNER_TEMP:?RUNNER_TEMP required}"
trap 'rm -f "$RUNNER_TEMP/i.exe"' EXIT
aws s3 cp "$src" "$RUNNER_TEMP/i.exe"
mapfile -t p < ci/resources-prefixes.txt
node tools/installer-extract.mjs "$RUNNER_TEMP/i.exe" lift/out-app/host-extra/resources "${p[@]}"
