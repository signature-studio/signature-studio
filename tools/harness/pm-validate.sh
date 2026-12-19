#!/usr/bin/env bash
# tools/harness/pm-validate.sh
# Re-validates raw PM plan JSON after OpenCode key wipe, runs guard/scan.sh, and writes has_actions /
# client_error_redrive to $GITHUB_OUTPUT.
# Env: ALLOW MODE NO_UNTRIAGED PLANNER_OUTCOME RUNNER_TEMP
set -euo pipefail
if [ -n "${OPENCODE_API_KEY+x}${OPENCODE_CONFIG_CONTENT+x}${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}${ACTIONS_ID_TOKEN_REQUEST_URL+x}" ]; then
  exec env -u OPENCODE_API_KEY -u OPENCODE_CONFIG_CONTENT -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL \
    bash --noprofile --norc -eo pipefail "$0" "$@"
fi
: "${RUNNER_TEMP:?}"

script_dir=$(cd "$(dirname "$0")" && pwd)
root_dir=$(cd "$script_dir/../.." && pwd)
ce_mode=false
[ "${MODE:-}" = "client-error" ] && ce_mode=true

emit() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'valid=%s\nhas_actions=%s\nclient_error_redrive=%s\n' "$1" "$2" "$3" >> "$GITHUB_OUTPUT"
  fi
}

if [ "${ALLOW:-false}" != "true" ]; then
  if [ "$ce_mode" = "true" ] && [ "${NO_UNTRIAGED:-false}" != "true" ]; then
    mkdir -p "$RUNNER_TEMP/pm-out"
    printf 'pm-plan precheck failed before budget check\n' > "$RUNNER_TEMP/pm-out/redrive-reason.txt"
    emit false false true
    exit 0
  fi
  emit true false false
  exit 0
fi

if [ "$ce_mode" = "true" ] && [ "${PLANNER_OUTCOME:-}" != "success" ]; then
  mkdir -p "$RUNNER_TEMP/pm-out"
  printf 'pm-plan failed (outcome=%s)\n' "${PLANNER_OUTCOME:-unknown}" > "$RUNNER_TEMP/pm-out/redrive-reason.txt"
  emit false false true
  exit 0
fi

if [ "$ce_mode" = "true" ] || [ "${MODE:-}" = "decompose" ]; then
  if ! { node "$script_dir/pm/index.mjs" validate "$RUNNER_TEMP/pm-out/raw-plan.txt" "$RUNNER_TEMP/pm-out/snapshot.json" \
        > "$RUNNER_TEMP/pm-out/plan.json" && bash "$root_dir/guard/scan.sh" "$RUNNER_TEMP/pm-out/plan.json"; }; then
    if [ "$ce_mode" = "true" ]; then
      mkdir -p "$RUNNER_TEMP/pm-out"
      printf 'pm-plan validation/scan failed\n' > "$RUNNER_TEMP/pm-out/redrive-reason.txt"
      emit false false true
    else
      emit false false false
    fi
    exit 0
  fi
else
  # Replenish mode has no downstream pm-report or client-error redrive consumer;
  # let validate / guard scan propagate natural non-zero failure rather than ending green unreported.
  node "$script_dir/pm/index.mjs" validate "$RUNNER_TEMP/pm-out/raw-plan.txt" "$RUNNER_TEMP/pm-out/snapshot.json" \
    > "$RUNNER_TEMP/pm-out/plan.json"
  bash "$root_dir/guard/scan.sh" "$RUNNER_TEMP/pm-out/plan.json"
fi

jq -c '{action,reason,issues:((.issues//[])|length),unblocks:((.unblocks//[])|length),splits:((.splits//[])|length),clientErrorVerdicts:((.clientErrorVerdicts//[])|length),clientErrorHandoffs:((.clientErrorHandoffs//[])|length)}' \
  "$RUNNER_TEMP/pm-out/plan.json"

has_act=$(jq -r '(.action == "apply") and ((((.issues//[])|length) + ((.unblocks//[])|length) + ((.splits//[])|length) + ((.clientErrorVerdicts//[])|length) + ((.clientErrorHandoffs//[])|length)) > 0)' \
  "$RUNNER_TEMP/pm-out/plan.json")
redrive=false
if [ "$ce_mode" = "true" ] && [ "$has_act" != "true" ]; then
  redrive=true
  jq -r '.reason // "client-error noop"' "$RUNNER_TEMP/pm-out/plan.json" > "$RUNNER_TEMP/pm-out/redrive-reason.txt"
fi
emit true "$has_act" "$redrive"
