#!/usr/bin/env bash
# tools/harness/run-pm-apply.sh
# Extracted, testable PM plan re-validation, scan, apply, and bounded client-error redrive script (HRN-15).
set -euo pipefail

: "${GH_REPO:?GH_REPO is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

script_dir=$(cd "$(dirname "$0")" && pwd)
root_dir=$(cd "$script_dir/../.." && pwd)
pm_in="${PM_IN:-$RUNNER_TEMP/pm-in}"
pm_plan_result="${PM_PLAN_RESULT:-success}"
client_error_mode="${CLIENT_ERROR_MODE:-false}"
client_error_redrive="${CLIENT_ERROR_REDRIVE:-false}"
read -r -a redrive_delays <<< "${PM_REDRIVE_DELAYS:-2 4}"

mint_once() {
  # Always mint fresh App token in GitHub Actions (SKIP_MINT_APP_TOKEN is ignored when GITHUB_ACTIONS=true).
  if [ "${GITHUB_ACTIONS:-}" = "true" ] || { [ "${SKIP_MINT_APP_TOKEN:-0}" != "1" ] && [ -z "${GH_CONFIG_DIR:-}" ]; }; then
    # shellcheck source=mint-app-token.sh
    . "$script_dir/mint-app-token.sh" --no-git-identity
  fi
}

run_redrive() {
  local reason_file=$1 flag=${2:-} attempt
  for attempt in 1 2; do
    if mint_once && node "$script_dir/pm/index.mjs" redrive-client-errors "$reason_file" ${flag:+"$flag"}; then
      return 0
    fi
    sleep "${redrive_delays[$((attempt - 1))]:-0}"
  done
  # Final attempt (3/3): last command's natural exit status propagates both under `set -e`
  # (direct call) and inside `||` contexts (where bash disables `set -e`).
  mint_once && node "$script_dir/pm/index.mjs" redrive-client-errors "$reason_file" ${flag:+"$flag"}
}

status_file="$RUNNER_TEMP/pm-apply-status.json"
printf '{"ok":false}\n' > "$status_file"

if [ "$client_error_redrive" = "true" ] || { [ "$client_error_mode" = "true" ] && { [ "$pm_plan_result" != "success" ] || [ "${PM_PLAN_VALID:-false}" != "true" ]; }; }; then
  rf="$pm_in/redrive-reason.txt"
  if [ ! -s "$rf" ]; then
    mkdir -p "$pm_in"
    printf 'pm-plan failed before artifact upload (result=%s, valid=%s)\n' "$pm_plan_result" "${PM_PLAN_VALID:-unknown}" > "$rf"
  fi
  run_redrive "$rf"
  printf '{"ok":false,"redriven":true}\n' > "$status_file"
  exit 0
fi

verified_plan="$RUNNER_TEMP/verified-plan.json"
if [ "${MODE:-}" = "decompose" ] || [ "$client_error_mode" = "true" ]; then
  val_rc=0
  {
    node "$script_dir/pm/index.mjs" validate "$pm_in/raw-plan.txt" "$pm_in/snapshot.json" > "$verified_plan" \
      && bash "$root_dir/guard/scan.sh" "$verified_plan"
  } || val_rc=$?

  if [ "$val_rc" -ne 0 ]; then
    if [ "$client_error_mode" = "true" ]; then
      printf 'pm-apply validate/scan failed (exit=%s)\n' "$val_rc" > "$RUNNER_TEMP/redrive-reason.txt"
      run_redrive "$RUNNER_TEMP/redrive-reason.txt"
    else
      run_redrive /dev/null --rearm || echo "::warning::run-pm-apply: fallback rearm failed" >&2
    fi
    printf '{"ok":false,"stage":"validate","rc":%s}\n' "$val_rc" > "$status_file"
    exit 0
  fi

  apply_rc=0
  {
    mint_once && node "$script_dir/pm/index.mjs" apply "$verified_plan"
  } || apply_rc=$?
  if [ "$apply_rc" -ne 0 ]; then
    if [ "$client_error_mode" = "true" ]; then
      printf 'pm-apply apply failed (exit=%s)\n' "$apply_rc" > "$RUNNER_TEMP/redrive-reason.txt"
      run_redrive "$RUNNER_TEMP/redrive-reason.txt"
    else
      run_redrive /dev/null --rearm || echo "::warning::run-pm-apply: fallback rearm failed" >&2
    fi
    printf '{"ok":false,"stage":"apply","rc":%s}\n' "$apply_rc" > "$status_file"
    exit 0
  fi
else
  # Replenish mode has no downstream pm-report or client-error redrive consumer:
  # rearm any pending client-error issues on invalid plan, then let validate/scan/apply propagate natural failure.
  if ! { node "$script_dir/pm/index.mjs" validate "$pm_in/raw-plan.txt" "$pm_in/snapshot.json" > "$verified_plan" \
        && bash "$root_dir/guard/scan.sh" "$verified_plan"; }; then
    run_redrive /dev/null --rearm || echo "::warning::run-pm-apply: fallback rearm failed" >&2
    node "$script_dir/pm/index.mjs" validate "$pm_in/raw-plan.txt" "$pm_in/snapshot.json" > "$verified_plan"
    bash "$root_dir/guard/scan.sh" "$verified_plan"
  fi
  mint_once
  node "$script_dir/pm/index.mjs" apply "$verified_plan"
fi

printf '{"ok":true}\n' > "$status_file"
