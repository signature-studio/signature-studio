#!/usr/bin/env bash
# tools/harness/verify-push-merge-group.sh
# Verifies via live GitHub Actions API that an exact completed/success `merge_group` ci.yml run
# already passed Tier-0, Tier-1 E2E, Tier-1 Perf Gate (L-105), both Merge Gates, and (when
# ENGINE_CHANGED=true) engine build/verification for this exact pushed GITHUB_SHA on refs/heads/main.
# Fails closed to `verified=false` (exit 0) on any mismatch, direct/bypass push, truncation, or API error
# so push: main cleanly falls back to running full Tier-1 E2E + Perf Gate + full bundle runtime checks.
set -euo pipefail

emit() {
  local val=$1
  echo "verified=$val"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "verified=$val" >> "$GITHUB_OUTPUT"
  fi
}

repo=${GH_REPO:-${GITHUB_REPOSITORY:-}}
sha=${GITHUB_SHA:-}
ref=${GITHUB_REF:-}
eng=${ENGINE_CHANGED:-false}
read -r -a delays <<< "${VERIFY_PUSH_MG_RETRY_DELAYS:-2 4 8}"

if [ -z "$repo" ] || [ "$ref" != "refs/heads/main" ] || ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { [ "$eng" != "true" ] && [ "$eng" != "false" ]; }; then
  echo "verify-push-merge-group: precheck not satisfied (repo=${repo:-unset} ref=${ref:-unset} sha=${sha:-unset} eng=$eng); verified=false" >&2
  emit false
  exit 0
fi

gh_api_json() {
  local endpoint=$1 validate_jq=$2 out="" rc=0 attempt
  for attempt in 1 2 3 4; do
    rc=0
    out=$(gh api "$endpoint" 2>/dev/null) || rc=$?
    if [ "$rc" -eq 0 ] && jq -e "$validate_jq" >/dev/null 2>&1 <<<"$out"; then
      printf '%s\n' "$out"
      return 0
    fi
    out=""
    if [ "$attempt" -lt 4 ]; then
      sleep "${delays[$((attempt - 1))]:-0}"
    fi
  done
  return 1
}

runs_json=$(gh_api_json \
  "repos/$repo/actions/workflows/ci.yml/runs?event=merge_group&head_sha=$sha&per_page=20" \
  'type == "object" and (.workflow_runs | type) == "array"') || {
  echo "verify-push-merge-group: failed to query merge_group runs for $sha (fail-closed); verified=false" >&2
  emit false
  exit 0
}

mapfile -t candidate_ids < <(
  jq -r --arg sha "$sha" '
    .workflow_runs[]
    | select(.event == "merge_group" and .head_sha == $sha and .status == "completed" and .conclusion == "success" and (.id | type) == "number")
    | .id
  ' <<<"$runs_json"
)

if [ "${#candidate_ids[@]}" -eq 0 ]; then
  echo "verify-push-merge-group: no completed/success merge_group ci.yml run found for $sha; verified=false" >&2
  emit false
  exit 0
fi

for run_id in "${candidate_ids[@]}"; do
  [ -n "$run_id" ] || continue
  jobs_json=$(gh_api_json \
    "repos/$repo/actions/runs/${run_id}/jobs?per_page=100" \
    'type == "object" and (.jobs | type) == "array" and ((.total_count == null) or ((.total_count | type) == "number" and .total_count <= (.jobs | length)))') || continue

  if jq -e --arg eng "$eng" '
    def passed($jobs; $n): any($jobs[]; .name == $n and .status == "completed" and .conclusion == "success");
    .jobs as $jobs
    | [
      "Tier-1 E2E (smoke-dpr1-1of2)",
      "Tier-1 E2E (smoke-dpr1-2of2)",
      "Tier-1 E2E (smoke-dpr2-1of2)",
      "Tier-1 E2E (smoke-dpr2-2of2)",
      "Tier-1 E2E (regression-dpr1-1of3)",
      "Tier-1 E2E (regression-dpr1-2of3)",
      "Tier-1 E2E (regression-dpr1-3of3)",
      "Tier-1 E2E (regression-dpr2-1of3)",
      "Tier-1 E2E (regression-dpr2-2of3)",
      "Tier-1 E2E (regression-dpr2-3of3)"
    ] as $req_e2e
    | passed($jobs; "Tier-0 Fast Gate (<3m, App Build + Guards + Diff Review)")
    and passed($jobs; "Merge Gate (app-ci)")
    and passed($jobs; "Merge Gate (engine-build)")
    and passed($jobs; "Tier-1 Perf Gate (L-105)")
    and all($req_e2e[]; passed($jobs; .))
    and all($jobs[] | select(.name | startswith("Tier-1 E2E (")); .status == "completed" and .conclusion == "success")
    and ($eng != "true"
         or passed($jobs; "Build Engine & Bundle (Zero-emsdk Cached)")
         or passed($jobs; "Verify Dependabot Engine Bundle (Trusted Main)"))
  ' >/dev/null <<<"$jobs_json"; then
    echo "verify-push-merge-group: verified passed merge_group run $run_id for $sha (engine_changed=$eng)" >&2
    emit true
    exit 0
  fi
done

echo "verify-push-merge-group: no merge_group run for $sha satisfied all required Tier-0/E2E/Perf/Merge-Gate checks; verified=false" >&2
emit false
