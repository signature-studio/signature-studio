#!/usr/bin/env bash
# tools/harness-v2/run-dependabot-engine-pre.sh [<pr_number> <head_sha> [base_ref=main]]
# On GITHUB_EVENT_NAME=issue_comment, validates the positional args, fetches origin/<base_ref> and refs/pull/<pr>/head
# anonymously (zero git -c), stages a fail-closed 3-way merge onto origin/<base_ref> via git merge-tree --write-tree,
# then runs Rust fmt/clippy/unit tests, app build, and builds open-source Rust binaries/staticlibs with zero secrets/R2.
set -euo pipefail
unset ACTIONS_RUNTIME_TOKEN ACTIONS_RUNTIME_URL ACTIONS_CACHE_URL ACTIONS_RESULTS_URL ACTIONS_CACHE_SERVICE_V2 ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL GH_TOKEN GITHUB_TOKEN GITHUB_ENV GITHUB_PATH GH_APP_CLIENT_ID GH_APP_PEM GH_REVIEW_APP_CLIENT_ID GH_REVIEW_APP_PEM APP_PRIVATE_KEY OPENCODE_API_KEY OPENCODE_OIDC_CLIENT_ID AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_REGION AWS_DEFAULT_REGION AWS_ENDPOINT_URL RUNS_ON_S3_BUCKET_CACHE RUNS_ON_S3_BUCKET_ENDPOINT RUNS_ON_S3_FORCE_PATH_STYLE R2_CACHE_ASSETS_ACCESS_KEY_ID R2_CACHE_ASSETS_SECRET_ACCESS_KEY R2_ARTIFACT_ACCESS_KEY_ID R2_ARTIFACT_SECRET_ACCESS_KEY CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
for _dep_env_var in $(compgen -e | grep -E '^(ACTIONS|AWS|R2|RUNS_ON_S3|CLOUDFLARE|GH_APP|GH_REVIEW_APP|OPENCODE)_' || true); do
  unset "$_dep_env_var"
done
unset _dep_env_var

if [ "${GITHUB_EVENT_NAME:-}" = "issue_comment" ]; then
  dep_pr="${1:-}"
  dep_sha="${2:-}"
  dep_base="${3:-main}"
  [[ "$dep_pr" =~ ^[1-9][0-9]*$ ]] || { echo "run-dependabot-engine-pre: invalid PR number: $dep_pr" >&2; exit 1; }
  [[ "$dep_sha" =~ ^[0-9a-fA-F]{40}$ ]] || { echo "run-dependabot-engine-pre: invalid head SHA: $dep_sha" >&2; exit 1; }
  dep_sha="${dep_sha,,}"
  [[ "$dep_base" =~ ^[A-Za-z0-9._/-]+$ ]] || { echo "run-dependabot-engine-pre: invalid base ref: $dep_base" >&2; exit 1; }
  if [ -n "$(git config --get-regexp '^http\..*extraheader' 2>/dev/null || true)" ]; then
    echo "run-dependabot-engine-pre: refusing fetch with persisted git http extraheader" >&2
    exit 1
  fi
  if [ "$(GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git rev-parse --is-shallow-repository)" = "true" ]; then
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 git fetch --no-tags --unshallow origin "+refs/heads/$dep_base:refs/remotes/origin/$dep_base" "+refs/pull/$dep_pr/head:refs/remotes/origin/pr-$dep_pr"
  else
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 git fetch --no-tags origin "+refs/heads/$dep_base:refs/remotes/origin/$dep_base" "+refs/pull/$dep_pr/head:refs/remotes/origin/pr-$dep_pr"
  fi
  test "$(GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git rev-parse --is-shallow-repository)" = "false"
  test "$(git rev-parse "refs/remotes/origin/pr-$dep_pr")" = "$dep_sha"
  merged_tree=$(GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git merge-tree --write-tree "origin/$dep_base" "refs/remotes/origin/pr-$dep_pr") || {
    echo "run-dependabot-engine-pre: 3-way merge of PR #$dep_pr ($dep_sha) onto origin/$dep_base conflicted (fail closed)" >&2
    exit 1
  }
  merged_tree=${merged_tree%%$'\n'*}
  [[ "$merged_tree" =~ ^[0-9a-f]{40}$ ]] || {
    echo "run-dependabot-engine-pre: unexpected merge-tree output: $merged_tree" >&2
    exit 1
  }
  merged_commit=$(
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    GIT_AUTHOR_NAME=dependabot-merge GIT_AUTHOR_EMAIL=dependabot-merge@invalid \
    GIT_COMMITTER_NAME=dependabot-merge GIT_COMMITTER_EMAIL=dependabot-merge@invalid \
    git commit-tree "$merged_tree" -p "$(git rev-parse "origin/$dep_base")" -p "$(git rev-parse "refs/remotes/origin/pr-$dep_pr")" -m "merge PR #$dep_pr onto origin/$dep_base"
  )
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git checkout -q --detach "$merged_commit"
fi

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
cargo test --locked --manifest-path lift/Cargo.toml -p ss-wasmgen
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
