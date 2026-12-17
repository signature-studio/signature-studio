#!/usr/bin/env bash
# tools/harness/run-dependabot-engine-gates.sh
# Stages prebuilt Dependabot Rust outputs with a fail-closed cargo shim and builds ONLY the unverified bundle.
set -euo pipefail

for _dep_env_var in $(compgen -e | grep -E '^(ACTIONS|AWS|R2|RUNS_ON_S3|CLOUDFLARE|GH_APP|GH_REVIEW_APP|OPENCODE)_' || true); do
  unset "$_dep_env_var"
done
unset GH_TOKEN GITHUB_TOKEN GITHUB_ENV GITHUB_PATH APP_PRIVATE_KEY _dep_env_var

stage="${RUNNER_TEMP:?RUNNER_TEMP required}/dep-rust"
for f in \
  "$stage/bin/ss-build" "$stage/bin/ss-wasmgen" "$stage/bin/ss-pe" "$stage/bin/ss-decode" \
  "$stage/mt/libss_rt_rust.a" "$stage/mt/libss_interp.a" \
  "$stage/st/libss_rt_rust.a" "$stage/st/libss_interp.a"; do
  [ -s "$f" ] || { echo "run-dependabot-engine-gates: missing $f" >&2; exit 1; }
done

mkdir -p \
  lift/target/release lift/target/wasm32-unknown-unknown/release \
  lift/crates/ss-interp/target/wasm32-unknown-unknown/release \
  .tmp-plugin-rt-cache/cargo-st/wasm32-unknown-unknown/release \
  .tmp-plugin-rt-cache/cargo-st/interp/wasm32-unknown-unknown/release

cp "$stage/bin/"* lift/target/release/
chmod +x lift/target/release/ss-build lift/target/release/ss-wasmgen lift/target/release/ss-pe lift/target/release/ss-decode
cp "$stage/mt/libss_rt_rust.a" lift/target/wasm32-unknown-unknown/release/libss_rt_rust.a
cp "$stage/mt/libss_interp.a" lift/crates/ss-interp/target/wasm32-unknown-unknown/release/libss_interp.a
cp "$stage/st/libss_rt_rust.a" .tmp-plugin-rt-cache/cargo-st/wasm32-unknown-unknown/release/libss_rt_rust.a
cp "$stage/st/libss_interp.a" .tmp-plugin-rt-cache/cargo-st/interp/wasm32-unknown-unknown/release/libss_interp.a

shim_dir="$RUNNER_TEMP/cargo-shim"
mkdir -p "$shim_dir"
cat > "$shim_dir/cargo" <<'SHIM'
#!/usr/bin/env bash
set -euo pipefail
root="${CARGO_SHIM_ROOT:?CARGO_SHIM_ROOT required}"
target_dir="${CARGO_TARGET_DIR:-}"
target_dir="${target_dir#"$root/"}"
rustflags="${RUSTFLAGS:-}"
norm=()
args=("$@")
i=0
while [ "$i" -lt "${#args[@]}" ]; do
  a="${args[$i]}"
  if [ "$a" = "--manifest-path" ] && [ $((i + 1)) -lt "${#args[@]}" ]; then
    norm+=("$a" "${args[$((i + 1))]#"$root/"}")
    i=$((i + 2))
  else
    norm+=("$a")
    i=$((i + 1))
  fi
done
match_args() {
  [ "$#" -eq "${#norm[@]}" ] || return 1
  local idx=0
  for expected in "$@"; do
    [ "${norm[$idx]}" = "$expected" ] || return 1
    idx=$((idx + 1))
  done
}
if [ -z "$target_dir" ] && [ -z "$rustflags" ] && match_args build --release --locked --manifest-path lift/Cargo.toml -p ss-wasmgen -p ss-pe -p ss-decode; then exit 0
elif [ -z "$target_dir" ] && [ -z "$rustflags" ] && match_args rustc --release --locked --target wasm32-unknown-unknown --manifest-path lift/Cargo.toml -p ss-rt-rust --lib -- -C target-feature=+atomics,+bulk-memory,+mutable-globals,+simd128 -C opt-level=3 -C panic=abort -C codegen-units=1 -C strip=debuginfo; then exit 0
elif [ -z "$target_dir" ] && [ "$rustflags" = "-C target-feature=+atomics,+bulk-memory,+mutable-globals,+simd128 -C panic=abort" ] && match_args build --release --locked --target wasm32-unknown-unknown --manifest-path lift/crates/ss-interp/Cargo.toml; then exit 0
elif [ "$target_dir" = ".tmp-plugin-rt-cache/cargo-st" ] && [ -z "$rustflags" ] && match_args rustc --release --locked --target wasm32-unknown-unknown --manifest-path lift/Cargo.toml -p ss-rt-rust --lib -- -C target-feature=+bulk-memory,+mutable-globals -C opt-level=s -C panic=abort -C codegen-units=1 -C strip=debuginfo; then exit 0
elif [ "$target_dir" = ".tmp-plugin-rt-cache/cargo-st/interp" ] && [ "$rustflags" = "-C target-feature=+bulk-memory,+mutable-globals,+simd128 -C panic=abort" ] && match_args build --release --locked --target wasm32-unknown-unknown --manifest-path lift/crates/ss-interp/Cargo.toml; then exit 0
else
  echo "cargo-shim: disallowed cargo invocation: ${norm[*]}" >&2
  exit 1
fi
SHIM
chmod +x "$shim_dir/cargo"

export CARGO_SHIM_ROOT="$PWD"
export PATH="$RUNNER_TEMP/wasm-tc/bin:$shim_dir:$PATH"
lift/target/release/ss-build engine
lift/target/release/ss-build bundle
