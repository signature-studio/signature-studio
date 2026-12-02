#!/usr/bin/env bash
# tools/harness-v2/run-engine-assets.sh HOST_HIT RESOURCES_HIT EXT_HIT [BUILD_SS_BUILD]
# Extracts host, resources, and external engine assets when R2 caches miss.
set -euo pipefail

host_hit=${1:-}
res_hit=${2:-}
ext_hit=${3:-}
build_ss=${4:-0}

if [ "$build_ss" = "1" ] && { [ "$host_hit" != "true" ] || [ "$ext_hit" != "true" ]; }; then
  cargo build --release --locked --manifest-path lift/Cargo.toml -p ss-build
fi
[ "$host_hit" = "true" ] || lift/target/release/ss-build extract
if [ "$res_hit" != "true" ]; then
  src=${SRC:?SRC required}
  bash tools/harness-v2/extract-resources.sh "$src"
fi
[ "$ext_hit" = "true" ] || lift/target/release/ss-build external
