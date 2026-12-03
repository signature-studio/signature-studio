#!/usr/bin/env bash
# tools/harness-v2/run-engine-gates.sh
# Builds engine + bundle (or builds app/dist and verifies exact-hash cached bundle when BUNDLE_HIT=true),
# enforces shared engine bundle gates, writes/verifies lift/out-app/bundle/wasm-func-names.tsv.gz, and exports bundle version.
set -euo pipefail

if [ "${BUNDLE_HIT:-}" = "true" ]; then
  npm ci --prefix app
  npm run build --prefix app
else
  export PATH="$RUNNER_TEMP/wasm-tc/bin:$PATH"
  lift/target/release/ss-build engine
  lift/target/release/ss-build bundle
fi

bash tools/harness-v2/verify-engine-bundle.sh

v=$(jq -er .bundle.version lift/out-app/bundle/raw/ss-Oz/manifest.json)
if [ "${BUNDLE_HIT:-}" != "true" ]; then
  gzip -9 -c lift/out-app/gen/wasm-func-names.tsv > lift/out-app/bundle/wasm-func-names.tsv.gz
fi
[ -s lift/out-app/bundle/wasm-func-names.tsv.gz ] || { echo "run-engine-gates: missing lift/out-app/bundle/wasm-func-names.tsv.gz" >&2; exit 1; }
echo "v=$v" >> "$GITHUB_OUTPUT"
