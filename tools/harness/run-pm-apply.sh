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
  local reason_file=$1 flag=${2:-} attempt rc=1
  for attempt in 1 2 3; do
    rc=0
    if mint_once && node "$script_dir/pm/index.mjs" redrive-client-errors "$reason_file" ${flag:+"$flag"}; then
      return 0
    else
      rc=$?
      if [ "$attempt" -lt 3 ]; then
        sleep "${redrive_delays[$((attempt - 1))]:-0}"
      fi
    fi
  done
  echo "::error::run-pm-apply: client-error redrive failed after 3 attempts (exit=$rc)" >&2
  return "$rc"
}

status_file="$RUNNER_TEMP/pm-apply-status.json"
printf '{"ok":false}\n' > "$status_file"

if [ "$client_error_redrive" = "true" ] || { [ "$client_error_mode" = "true" ] && { [ "$pm_plan_result" != "success" ] || [ "${PM_PLAN_VALID:-true}" != "true" ]; }; }; then
  rf="$pm_in/redrive-reason.txt"
  if [ ! -s "$rf" ]; then
    mkdir -p "$pm_in"
    printf 'pm-plan failed before artifact upload (result=%s, valid=%s)\n' "$pm_plan_result" "${PM_PLAN_VALID:-unknown}" > "$rf"
  fi
  run_redrive "$rf" || true
  printf '{"ok":false,"redriven":true}\n' > "$status_file"
  exit 0
fi

verified_plan="$RUNNER_TEMP/verified-plan.json"
rc=0
{
  node "$script_dir/pm/index.mjs" validate "$pm_in/raw-plan.txt" "$pm_in/snapshot.json" > "$verified_plan" \
    && bash "$root_dir/guard/scan.sh" "$verified_plan" \
    && mint_once \
    && node "$script_dir/pm/index.mjs" apply "$verified_plan"
} || rc=$?

if [ "$rc" -ne 0 ]; then
  rrc=0
  if [ "$client_error_mode" = "true" ]; then
    printf 'pm-apply validate/scan/apply failed (exit=%s)\n' "$rc" > "$RUNNER_TEMP/redrive-reason.txt"
    run_redrive "$RUNNER_TEMP/redrive-reason.txt" || rrc=$?
  else
    run_redrive /dev/null --rearm || rrc=$?
  fi
  if [ "$rrc" -ne 0 ]; then
    echo "::warning::run-pm-apply: fallback redrive failed (exit=$rrc)" >&2
  fi
  printf '{"ok":false,"rc":%s}\n' "$rc" > "$status_file"
  exit 0
fi

printf '{"ok":true}\n' > "$status_file"
