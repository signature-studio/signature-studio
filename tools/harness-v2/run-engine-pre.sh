#!/usr/bin/env bash
# tools/harness-v2/run-engine-pre.sh
# Configures Rust toolchain, runs Rust fmt/clippy lint gates, bare wasm-tc PATH, app/dist, ss-build release binary, and Rust unit tests.
set -euo pipefail

rustup target add wasm32-unknown-unknown
rustup component add rustfmt clippy

cargo fmt --manifest-path lift/Cargo.toml --all -- --check
cargo fmt --manifest-path lift/crates/ss-interp/Cargo.toml -- --check
cargo clippy --locked --manifest-path lift/Cargo.toml --workspace --all-targets -- -D warnings
cargo clippy --locked --manifest-path lift/crates/ss-interp/Cargo.toml --all-targets -- -D warnings
cargo clippy --locked --manifest-path lift/Cargo.toml -p ss-rt-rust --target wasm32-unknown-unknown -- -D warnings
cargo clippy --locked --manifest-path lift/crates/ss-interp/Cargo.toml --target wasm32-unknown-unknown -- -D warnings

echo "$RUNNER_TEMP/wasm-tc/bin" >> "$GITHUB_PATH"
export PATH="$RUNNER_TEMP/wasm-tc/bin:$PATH"
"$RUNNER_TEMP/wasm-tc/bin/clang++" --version
"$RUNNER_TEMP/wasm-tc/bin/wasm-ld" --version

npm ci --prefix app
npm run build --prefix app
if [ "${RUST_CACHE_HIT:-}" = "true" ] && [ -x lift/target/release/ss-build ] && [ -x lift/target/release/ss-wasmgen ] && [ -x lift/target/release/ss-pe ] && [ -x lift/target/release/ss-decode ]; then
  echo "run-engine-pre: exact rust-ss-build-v3 cache hit; skipping redundant cargo build --release (reusing cached ss-* binaries)"
else
  cargo build --release --locked --manifest-path lift/Cargo.toml
fi
cargo test --locked --manifest-path lift/Cargo.toml -p ss-build
cargo test --locked --manifest-path lift/Cargo.toml -p ss-rt-rust
cargo test --locked --manifest-path lift/Cargo.toml -p ss-wasmgen
cargo test --locked --manifest-path lift/crates/ss-interp/Cargo.toml
