#!/usr/bin/env bash
# tools/harness-v2/run-dependabot-engine-pre.sh
# Runs Rust fmt/clippy/unit tests, app build, and builds open-source Rust binaries/staticlibs with zero secrets/R2.
set -euo pipefail
unset ACTIONS_RUNTIME_TOKEN ACTIONS_RUNTIME_URL ACTIONS_CACHE_URL ACTIONS_RESULTS_URL ACTIONS_CACHE_SERVICE_V2 ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL GH_TOKEN GITHUB_TOKEN GITHUB_ENV GITHUB_PATH GH_APP_CLIENT_ID GH_APP_PEM GH_REVIEW_APP_CLIENT_ID GH_REVIEW_APP_PEM APP_PRIVATE_KEY OPENCODE_API_KEY OPENCODE_OIDC_CLIENT_ID AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_REGION AWS_DEFAULT_REGION AWS_ENDPOINT_URL RUNS_ON_S3_BUCKET_CACHE RUNS_ON_S3_BUCKET_ENDPOINT RUNS_ON_S3_FORCE_PATH_STYLE R2_CACHE_ASSETS_ACCESS_KEY_ID R2_CACHE_ASSETS_SECRET_ACCESS_KEY R2_ARTIFACT_ACCESS_KEY_ID R2_ARTIFACT_SECRET_ACCESS_KEY CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
for _dep_env_var in $(compgen -e | grep -E '^(ACTIONS|AWS|R2|RUNS_ON_S3|CLOUDFLARE|GH_APP|GH_REVIEW_APP|OPENCODE)_' || true); do
  unset "$_dep_env_var"
done
unset _dep_env_var

rustup target add wasm32-unknown-unknown
rustup component add rustfmt clippy

cargo fmt --manifest-path lift/Cargo.toml --all -- --check
cargo fmt --manifest-path lift/crates/ss-interp/Cargo.toml -- --check
cargo clippy --locked --manifest-path lift/Cargo.toml --workspace --all-targets -- -D warnings
cargo clippy --locked --manifest-path lift/crates/ss-interp/Cargo.toml --all-targets -- -D warnings
cargo clippy --locked --manifest-path lift/Cargo.toml -p ss-rt-rust --target wasm32-unknown-unknown -- -D warnings
cargo clippy --locked --manifest-path lift/crates/ss-interp/Cargo.toml --target wasm32-unknown-unknown -- -D warnings
cargo test --locked --manifest-path lift/Cargo.toml -p ss-build
cargo test --locked --manifest-path lift/Cargo.toml -p ss-rt-rust
cargo test --locked --manifest-path lift/crates/ss-interp/Cargo.toml

npm ci --prefix app
npm run build --prefix app

cargo build --release --locked --manifest-path lift/Cargo.toml
cargo rustc --release --locked --target wasm32-unknown-unknown --manifest-path lift/Cargo.toml -p ss-rt-rust --lib -- \
  -C target-feature=+atomics,+bulk-memory,+mutable-globals,+simd128 -C opt-level=3 -C panic=abort -C codegen-units=1 -C strip=debuginfo
RUSTFLAGS="-C target-feature=+atomics,+bulk-memory,+mutable-globals,+simd128 -C panic=abort" \
  cargo build --release --locked --target wasm32-unknown-unknown --manifest-path lift/crates/ss-interp/Cargo.toml
CARGO_TARGET_DIR=.tmp-plugin-rt-cache/cargo-st \
  cargo rustc --release --locked --target wasm32-unknown-unknown --manifest-path lift/Cargo.toml -p ss-rt-rust --lib -- \
  -C target-feature=+bulk-memory,+mutable-globals -C opt-level=s -C panic=abort -C codegen-units=1 -C strip=debuginfo
CARGO_TARGET_DIR=.tmp-plugin-rt-cache/cargo-st/interp \
  RUSTFLAGS="-C target-feature=+bulk-memory,+mutable-globals,+simd128 -C panic=abort" \
  cargo build --release --locked --target wasm32-unknown-unknown --manifest-path lift/crates/ss-interp/Cargo.toml

stage="${RUNNER_TEMP:?RUNNER_TEMP required}/dep-rust"
rm -rf "$stage"
mkdir -p "$stage/bin" "$stage/mt" "$stage/st"
cp lift/target/release/ss-build lift/target/release/ss-wasmgen lift/target/release/ss-pe lift/target/release/ss-decode "$stage/bin/"
cp lift/target/wasm32-unknown-unknown/release/libss_rt_rust.a "$stage/mt/libss_rt_rust.a"
cp lift/crates/ss-interp/target/wasm32-unknown-unknown/release/libss_interp.a "$stage/mt/libss_interp.a"
cp .tmp-plugin-rt-cache/cargo-st/wasm32-unknown-unknown/release/libss_rt_rust.a "$stage/st/libss_rt_rust.a"
cp .tmp-plugin-rt-cache/cargo-st/interp/wasm32-unknown-unknown/release/libss_interp.a "$stage/st/libss_interp.a"

for f in \
  "$stage/bin/ss-build" \
  "$stage/bin/ss-wasmgen" \
  "$stage/bin/ss-pe" \
  "$stage/bin/ss-decode" \
  "$stage/mt/libss_rt_rust.a" \
  "$stage/mt/libss_interp.a" \
  "$stage/st/libss_rt_rust.a" \
  "$stage/st/libss_interp.a"; do
  test -s "$f"
done
