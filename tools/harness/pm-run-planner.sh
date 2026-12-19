#!/usr/bin/env bash
# tools/harness/pm-run-planner.sh
# Runs sandboxed read-only PM OpenCode planner with 1 validation/scan retry and cleans up keys on EXIT.
# Env: OPENCODE_MODEL RUNNER_TEMP (optional OPENCODE_BIN)
set -euo pipefail
if [ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}${ACTIONS_ID_TOKEN_REQUEST_URL+x}" ]; then
  exec env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL bash --noprofile --norc -eo pipefail "$0" "$@"
fi
: "${OPENCODE_MODEL:?}" "${RUNNER_TEMP:?}"

script_dir=$(cd "$(dirname "$0")" && pwd)
root_dir=$(cd "$script_dir/../.." && pwd)
opencode_bin="${OPENCODE_BIN:-opencode}"

op_ok=1
cleanup() {
  if [ "$op_ok" != "1" ] && [ -s "$RUNNER_TEMP/pm-stderr.log" ]; then
    tail -n 80 "$RUNNER_TEMP/pm-stderr.log" >&2 || true
  fi
  rm -rf .opencode "$HOME/.local/share/opencode" "$HOME/.config/opencode"
  if [ -n "${GITHUB_ENV:-}" ]; then
    printf 'OPENCODE_API_KEY=\nOPENCODE_CONFIG_CONTENT=\n' >> "$GITHUB_ENV" || true
  fi
}
trap cleanup EXIT

env -u OPENCODE_API_KEY -u OPENCODE_CONFIG_CONTENT \
  node "$script_dir/llm-review.mjs" write-readonly-config pm "$OPENCODE_MODEL" .opencode/opencode.jsonc

pf="$RUNNER_TEMP/pm-prompt.md"
for attempt in 1 2; do
  : > "$RUNNER_TEMP/pm-val.err"
  : > "$RUNNER_TEMP/pm-scan.err"
  op_ok=0
  env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL -u GITHUB_ENV -u GITHUB_PATH \
    "$opencode_bin" run --agent pm < "$pf" > "$RUNNER_TEMP/pm-out/raw-plan.txt" 2> "$RUNNER_TEMP/pm-stderr.log"
  op_ok=1
  if env -u OPENCODE_API_KEY -u OPENCODE_CONFIG_CONTENT \
      node "$script_dir/pm/index.mjs" validate "$RUNNER_TEMP/pm-out/raw-plan.txt" "$RUNNER_TEMP/pm-out/snapshot.json" \
        > "$RUNNER_TEMP/pm-out/plan.json" 2> "$RUNNER_TEMP/pm-val.err" \
    && env -u OPENCODE_API_KEY -u OPENCODE_CONFIG_CONTENT \
      bash "$root_dir/guard/scan.sh" "$RUNNER_TEMP/pm-out/plan.json" > "$RUNNER_TEMP/pm-scan.err" 2>&1; then
    exit 0
  fi
  cat "$RUNNER_TEMP/pm-val.err" "$RUNNER_TEMP/pm-scan.err" > "$RUNNER_TEMP/pm-retry.err"
  cat "$RUNNER_TEMP/pm-retry.err" >&2 || true
  [ "$attempt" -lt 2 ] || break
  env -u OPENCODE_API_KEY -u OPENCODE_CONFIG_CONTENT \
    node "$script_dir/pm/index.mjs" build-retry-prompt "$RUNNER_TEMP/pm-prompt.md" \
      "$RUNNER_TEMP/pm-out/raw-plan.txt" "$RUNNER_TEMP/pm-retry.err" > "$RUNNER_TEMP/pm-prompt-retry.md"
  pf="$RUNNER_TEMP/pm-prompt-retry.md"
done
