#!/usr/bin/env bash
# tools/harness-v2/run-engine-gates.sh
# Builds engine + bundle and enforces shared engine bundle gates, then exports func-names and bundle version.
set -euo pipefail

export PATH="$RUNNER_TEMP/wasm-tc/bin:$PATH"
lift/target/release/ss-build engine
lift/target/release/ss-build bundle

bash tools/harness-v2/verify-engine-bundle.sh

v=$(jq -er .bundle.version lift/out-app/bundle/raw/ss-Oz/manifest.json)
gzip -9 -c lift/out-app/gen/wasm-func-names.tsv > "$RUNNER_TEMP/wasm-func-names.tsv.gz"
echo "v=$v" >> "$GITHUB_OUTPUT"
