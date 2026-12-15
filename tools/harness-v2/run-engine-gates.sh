#!/usr/bin/env bash
# tools/harness-v2/run-engine-gates.sh
# Builds engine + bundle (or builds app/dist and verifies exact-hash cached bundle when BUNDLE_HIT=true),
# runs real-DLL ss-pe / ss-decode Rust tests fail-closed with zero SKIPPED outputs (T-01),
# enforces shared engine bundle gates, writes/verifies lift/out-app/bundle/wasm-func-names.tsv.gz, and exports bundle version.
set -euo pipefail

real_dll_logs=()
cleanup_real_dll_logs() {
  if [ "${#real_dll_logs[@]}" -gt 0 ]; then
    rm -f "${real_dll_logs[@]}"
  fi
}
trap cleanup_real_dll_logs EXIT

run_real_dll_rust_tests() {
  local flengine="$PWD/lift/out-app/host/binaries/win64/FLEngine_x64.dll"
  local dsp_raw="$PWD/lift/out-app/host/lift/out-ext/dsp_ippv2_x64.dll"
  local dsp_rebased="$PWD/lift/out-app/dll/dsp_ippv2_x64.2000000.dll"
  local blend2d="$PWD/lift/out-app/dll/Blend2D.4700000.dll"
  local freetype="$PWD/lift/out-app/dll/freetype_x64.4b00000.dll"
  local qfc="$PWD/lift/out-app/host/lift/out-qfc/quickfontcache_x64.dll"
  local sytrus="$PWD/lift/out-app/host/lift/out-plugins/generators.sytrus.sytrus_x64.dll"
  local balance="$PWD/lift/out-app/host/lift/out-plugins/effects.fruity-balance.fruity_balance_x64.dll"
  local setjmp_balance="$PWD/lift/out-app/host-extra/plugins/Plugins/Fruity/Effects/Fruity Balance/Fruity Balance_x64.dll"
  local setjmp_filter="$PWD/lift/out-app/host-extra/plugins/Plugins/Fruity/Effects/Fruity Filter/Fruity Filter_x64.dll"
  local f
  for f in "$flengine" "$dsp_raw" "$dsp_rebased" "$blend2d" "$freetype" "$qfc" "$sytrus" "$balance" "$setjmp_balance" "$setjmp_filter"; do
    [ -s "$f" ] || { echo "run-engine-gates: missing real DLL for Rust tests: $f" >&2; exit 1; }
  done

  local pass1_log pass2_log pass1_rc=0 pass2_rc=0 fail=0
  pass1_log=$(mktemp "${RUNNER_TEMP:-/tmp}/ss-real-dll-pass1.XXXXXX")
  real_dll_logs+=("$pass1_log")
  pass2_log=$(mktemp "${RUNNER_TEMP:-/tmp}/ss-real-dll-pass2.XXXXXX")
  real_dll_logs+=("$pass2_log")

  # Pass 1: all ss-pe + ss-decode tests using unrebased dsp_ippv2_x64.dll (0x180000000),
  # deferring the two msvc_switch tests that require the 0x2000000-rebased image to Pass 2.
  CARGO_INCREMENTAL=0 \
  CARGO_PROFILE_DEV_DEBUG=0 \
  FLENGINE_PE="$flengine" \
  FLENGINE_DLL="$flengine" \
  DSP_IPPV2_PE="$dsp_raw" \
  BLEND2D_PE="$blend2d" \
  FREETYPE_PE="$freetype" \
  QFC_PE="$qfc" \
  SYTRUS_PE="$sytrus" \
  BALANCE_PE="$balance" \
    cargo test --locked --no-fail-fast --manifest-path lift/Cargo.toml -p ss-pe -p ss-decode -- --nocapture --skip dsp_ippv2_f_ 2>&1 | tee "$pass1_log" || pass1_rc=$?

  # Pass 2: msvc_switch tests that require the 0x2000000-rebased dsp_ippv2_x64.2000000.dll.
  CARGO_INCREMENTAL=0 \
  CARGO_PROFILE_DEV_DEBUG=0 \
  FLENGINE_PE="$flengine" \
  FLENGINE_DLL="$flengine" \
  DSP_IPPV2_PE="$dsp_rebased" \
  BLEND2D_PE="$blend2d" \
  FREETYPE_PE="$freetype" \
  QFC_PE="$qfc" \
  SYTRUS_PE="$sytrus" \
  BALANCE_PE="$balance" \
    cargo test --locked --no-fail-fast --manifest-path lift/Cargo.toml -p ss-decode --test msvc_switch dsp_ippv2_f_ -- --nocapture 2>&1 | tee "$pass2_log" || pass2_rc=$?

  if grep -qE 'SKIPPED|skip:' "$pass1_log"; then
    echo "run-engine-gates: real-DLL Rust tests (pass 1) reported skipped test(s); failing closed (T-01)" >&2
    grep -nE 'SKIPPED|skip:' "$pass1_log" >&2
    fail=1
  fi
  if grep -qE 'SKIPPED|skip:' "$pass2_log"; then
    echo "run-engine-gates: real-DLL Rust tests (pass 2) reported skipped test(s); failing closed (T-01)" >&2
    grep -nE 'SKIPPED|skip:' "$pass2_log" >&2
    fail=1
  fi

  local pass1_passed pass1_failed pass1_ignored pass1_filtered
  read -r pass1_passed pass1_failed pass1_ignored pass1_filtered < <(
    awk '/^test result: / { p += $4; f += $6; ig += $8; fl += $12 } END { printf "%d %d %d %d\n", p + 0, f + 0, ig + 0, fl + 0 }' "$pass1_log"
  )
  local pass2_passed pass2_failed pass2_ignored
  read -r pass2_passed pass2_failed pass2_ignored < <(
    awk '/^test result: / { p += $4; f += $6; ig += $8 } END { printf "%d %d %d\n", p + 0, f + 0, ig + 0 }' "$pass2_log"
  )
  if [ "$pass1_rc" -ne 0 ] || [ "$pass1_passed" -le 0 ] || [ "$pass1_failed" -ne 0 ] || [ "$pass1_ignored" -ne 0 ]; then
    echo "run-engine-gates: real-DLL Rust tests (pass 1) failed: rc=$pass1_rc passed=$pass1_passed failed=$pass1_failed ignored=$pass1_ignored filtered=$pass1_filtered (T-01)" >&2
    fail=1
  fi
  if [ "$pass2_rc" -ne 0 ] || [ "$pass2_passed" -lt 2 ] || [ "$pass2_failed" -ne 0 ] || [ "$pass2_ignored" -ne 0 ] || [ "$pass2_passed" -ne "$pass1_filtered" ]; then
    echo "run-engine-gates: real-DLL Rust tests (pass 2) failed: rc=$pass2_rc passed=$pass2_passed failed=$pass2_failed ignored=$pass2_ignored pass1_filtered=$pass1_filtered (T-01)" >&2
    fail=1
  fi
  if [ "$fail" -ne 0 ]; then
    exit 1
  fi
  echo "run-engine-gates: real-DLL Rust tests passed (pass1=$pass1_passed, pass2=$pass2_passed, total=$((pass1_passed + pass2_passed)), 0 skipped)"
}

if [ "${BUNDLE_HIT:-}" = "true" ]; then
  npm ci --prefix app
  npm run build --prefix app
else
  export PATH="$RUNNER_TEMP/wasm-tc/bin:$PATH"
  lift/target/release/ss-build engine
  run_real_dll_rust_tests
  lift/target/release/ss-build bundle
fi

bash tools/harness-v2/verify-engine-bundle.sh

v=$(jq -er .bundle.version lift/out-app/bundle/raw/ss-Oz/manifest.json)
if [ "${BUNDLE_HIT:-}" != "true" ]; then
  gzip -9 -c lift/out-app/gen/wasm-func-names.tsv > lift/out-app/bundle/wasm-func-names.tsv.gz
fi
[ -s lift/out-app/bundle/wasm-func-names.tsv.gz ] || { echo "run-engine-gates: missing lift/out-app/bundle/wasm-func-names.tsv.gz" >&2; exit 1; }
echo "v=$v" >> "$GITHUB_OUTPUT"
