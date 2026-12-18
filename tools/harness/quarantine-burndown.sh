#!/usr/bin/env bash
# tools/harness/quarantine-burndown.sh
# Aggregates sharded quarantine JSONL artifacts, reports per-area coverage/expectFail/skipped counts
# to GITHUB_STEP_SUMMARY, and runs tools/e2e/judge-coverage.jq as an active coverage gate (E2E-02/03).
set -euo pipefail
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

results_dir="${RESULTS_DIR:-$RUNNER_TEMP/results}"
out_json="${OUT_JSON:-$RUNNER_TEMP/coverage.json}"

mapfile -t runs < <(find "$results_dir" -type f -name '*.jsonl' | LC_ALL=C sort)
if [ "${#runs[@]}" -eq 0 ]; then
  echo "quarantine-burndown: no .jsonl artifacts found under $results_dir" >&2
  exit 1
fi

args=()
for f in "${runs[@]}"; do
  args+=(--run "$f")
done

node tools/e2e/coverage.mjs --features tools/e2e/features "${args[@]}" --out "$out_json"

skipped_total=$(jq -s '[.[].skipped // [] | length] | add // 0' "${runs[@]}" 2>/dev/null || echo 0)
summary=$(
  {
    printf '### Quarantine Coverage & expectFail Burndown\n\n'
    printf -- '- Shards collected: `%d` · Budget-skipped scenarios: `%s`\n\n' "${#runs[@]}" "$skipped_total"
    printf '| Area | Covered / Features | Scenarios | expectFail (failed / unexpectedPass) |\n'
    printf '|---|---|---|---|\n'
    jq -r '.perArea | to_entries[] | "| \(.key) | \(.value.covered)/\(.value.features) (\(.value.ratio)) | \(.value.scenarios) | \(.value.expectFail.failed // 0) / \(.value.expectFail.unexpectedPass // 0) |"' "$out_json"
  }
)
printf '%s\n' "$summary"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  printf '%s\n' "$summary" >> "$GITHUB_STEP_SUMMARY"
fi

# Active coverage gate (E2E-02): fail if unknownCovers > 0, unexpectedPass > 0, or any area falls below .min.
jq -e -f tools/e2e/judge-coverage.jq "$out_json" >/dev/null
