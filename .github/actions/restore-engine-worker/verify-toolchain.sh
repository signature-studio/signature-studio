#!/usr/bin/env bash
# restore-engine-worker: verify restored wasm-tc (fail-closed), warn on asset cache misses, build ss-* on miss, register PATH.
# env: RUST_CACHE_HIT (steps.rust-cache.outputs.cache-hit)
set -euo pipefail
[ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}${ACTIONS_ID_TOKEN_REQUEST_URL+x}" ] \
  || exec env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL bash --noprofile --norc -eo pipefail "$0" "$@"
test -x "$RUNNER_TEMP/wasm-tc/bin/clang++" && test -x "$RUNNER_TEMP/wasm-tc/bin/wasm-ld" \
  && test -d "$RUNNER_TEMP/wasm-tc/share/wasi-sysroot/include/c++/v1" && test -d "$RUNNER_TEMP/wasm-tc/lib/clang"
for d in lift/out-app/host lift/out-app/host-extra/resources lift/out-app/host-extra/plugins lift/out-app/external; do
  [ -d "$d" ] || echo "::warning::restore-engine-worker: exact-key cache miss for $d (read-only worker cannot re-extract installer)"
done
[ -s lift/out-app/host/extract-manifest.sha256 ] \
  || echo "::warning::restore-engine-worker: missing lift/out-app/host/extract-manifest.sha256 in restored host cache"
rustup target add wasm32-unknown-unknown && rustup component add rustfmt clippy
if [ "${RUST_CACHE_HIT:-}" != "true" ] || [ ! -x lift/target/release/ss-build ] || [ ! -x lift/target/release/ss-wasmgen ] \
  || [ ! -x lift/target/release/ss-pe ] || [ ! -x lift/target/release/ss-decode ]; then
  env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL cargo build --release --locked --manifest-path lift/Cargo.toml
fi
echo "$RUNNER_TEMP/wasm-tc/bin" >> "$GITHUB_PATH"
