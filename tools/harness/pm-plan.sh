#!/usr/bin/env bash
# tools/harness/pm-plan.sh
# Collects live backlog snapshot, runs deterministic precheck budget gate, and builds PM prompt.
# Env: GH_REPO ISSUE MODE (replenish|decompose|client-error) RUNNER_TEMP GH_TOKEN
set -euo pipefail
if [ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}${ACTIONS_ID_TOKEN_REQUEST_URL+x}" ]; then
  exec env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL bash --noprofile --norc -eo pipefail "$0" "$@"
fi
: "${GH_REPO:?}" "${ISSUE:?}" "${MODE:?}" "${RUNNER_TEMP:?}"
abort_pm_plan() {
  echo "$1" >&2
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'allow=false\nno_untriaged=false\n' >> "$GITHUB_OUTPUT"
  fi
  exit 0
}
[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || abort_pm_plan "pm-plan: invalid ISSUE"
case "$MODE" in replenish|decompose|client-error) ;; *) abort_pm_plan "pm-plan: invalid MODE: $MODE" ;; esac

pm=$(cd "$(dirname "$0")" && pwd)/pm/index.mjs
mkdir -p "$RUNNER_TEMP/pm-out"
printf 'null\n' > "$RUNNER_TEMP/decompose.json"
printf 'null\n' > "$RUNNER_TEMP/client-error.json"
ce_mode=false
case "$MODE" in
  client-error)
    ce_mode=true
    trigger="client-error triage triggered by issue #$ISSUE"
    node "$pm" collect-client-errors "$GH_REPO" "$ISSUE" > "$RUNNER_TEMP/client-error.json"
    ;;
  decompose)
    trigger="decompose request for issue #$ISSUE"
    node "$pm" collect-decompose "$GH_REPO" "$ISSUE" > "$RUNNER_TEMP/decompose.json"
    ;;
  replenish)
    trigger="backlog replenish triggered by completed task #$ISSUE"
    ;;
esac

node "$pm" collect-open "$GH_REPO" > "$RUNNER_TEMP/open-issues.json"
node "$pm" collect-closed "$GH_REPO" > "$RUNNER_TEMP/closed-issues.json"
node "$pm" collect-open-prs "$GH_REPO" > "$RUNNER_TEMP/open-prs.json"
git log --first-parent -n 40 --pretty=format:'%h %cs %s' > "$RUNNER_TEMP/recent-commits.txt" || : > "$RUNNER_TEMP/recent-commits.txt"

jq -n \
  --arg mode "$MODE" \
  --arg trigger "$trigger" \
  --argjson clientErrorMode "$ce_mode" \
  --slurpfile decomposeTarget "$RUNNER_TEMP/decompose.json" \
  --slurpfile clientErrorTargets "$RUNNER_TEMP/client-error.json" \
  --slurpfile open "$RUNNER_TEMP/open-issues.json" \
  --slurpfile closed "$RUNNER_TEMP/closed-issues.json" \
  --slurpfile prs "$RUNNER_TEMP/open-prs.json" \
  --rawfile recentCommits "$RUNNER_TEMP/recent-commits.txt" \
  '{
    mode: $mode,
    trigger: $trigger,
    clientErrorMode: $clientErrorMode,
    triggerPr: null,
    decomposeTarget: $decomposeTarget[0],
    clientErrorTargets: (if $clientErrorMode then $clientErrorTargets[0] else null end),
    openIssues: $open[0],
    closedIssues: $closed[0],
    openPrs: $prs[0],
    recentMainCommits: $recentCommits
  }' > "$RUNNER_TEMP/pm-out/snapshot.json"

budget=$(node "$pm" precheck "$RUNNER_TEMP/pm-out/snapshot.json")
echo "$budget"
allow=$(jq -r '.allow // false' <<<"$budget")
no_untriaged=false
if [ "$ce_mode" = "true" ] && jq -e '.allow == false and ((.targetIssues // []) | length == 0)' <<<"$budget" >/dev/null; then
  no_untriaged=true
fi
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  printf 'allow=%s\nno_untriaged=%s\n' "$allow" "$no_untriaged" >> "$GITHUB_OUTPUT"
fi
if [ "$allow" = "true" ]; then
  node "$pm" build-prompt AGENTS.md pm-work/plan.md pm-work/ledger/instructions.tsv "$RUNNER_TEMP/pm-out/snapshot.json" \
    > "$RUNNER_TEMP/pm-prompt.md"
fi
