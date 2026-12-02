#!/usr/bin/env bash
# tools/harness-v2/run-engine-assets.sh HOST_HIT RESOURCES_HIT EXT_HIT BUILD_SS_BUILD PLUGINS_HIT
# Extracts host, resources, builtin plugins, and external engine assets when R2 caches miss.
set -euo pipefail

host_hit=${1:-}
res_hit=${2:-}
ext_hit=${3:-}
build_ss=${4:-0}
plugins_hit=${5?plugins_hit required}

if [ "$build_ss" = "1" ] && { [ "$host_hit" != "true" ] || [ "$ext_hit" != "true" ]; }; then
  cargo build --release --locked --manifest-path lift/Cargo.toml -p ss-build
fi
[ "$host_hit" = "true" ] || lift/target/release/ss-build extract
if [ "$res_hit" != "true" ] || [ "$plugins_hit" != "true" ]; then
  src=${SRC:?SRC required}
  bash tools/harness-v2/extract-resources.sh "$src" "$res_hit" "$plugins_hit"
fi
[ "$ext_hit" = "true" ] || lift/target/release/ss-build external
