#!/usr/bin/env bash
# tools/harness/pm-report.sh
# Posts the Harness V3 structured report comment (`<!-- harness-v3:report {json} -->`) on the trigger Issue
# after pm.yml completes decompose mode, so BridgeStateDO transitions cleanly without waiting for lease expiry.
# Env: GH_REPO ISSUE MODE IDEMPOTENCY_KEY GITHUB_RUN_ID PM_PLAN_RESULT PM_APPLY_RESULT RUNNER_TEMP + App creds
set -euo pipefail
: "${GH_REPO:?}" "${ISSUE:?}" "${MODE:?}" "${IDEMPOTENCY_KEY:?}" "${GITHUB_RUN_ID:?}"

# Only decompose targets an open Running issue awaiting a PM verdict in BridgeStateDO.
[ "$MODE" = "decompose" ] || exit 0
[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || { echo "pm-report: invalid ISSUE" >&2; exit 0; }

script_dir=$(cd "$(dirname "$0")" && pwd)
if [ "${SKIP_MINT_APP_TOKEN:-0}" != "1" ] && [ -z "${GH_CONFIG_DIR:-}" ]; then
  # shellcheck source=mint-app-token.sh
  . "$script_dir/mint-app-token.sh" --no-git-identity
fi

ok=true
[ "${PM_PLAN_RESULT:-}" = "success" ] || ok=false
[ "${PM_PLAN_VALID:-false}" = "true" ] || ok=false
case "${PM_APPLY_RESULT:-skipped}" in success|skipped) ;; *) ok=false ;; esac
if [ -f "${RUNNER_TEMP:-/tmp}/pm-apply-status.json" ]; then
  jq -e '.ok == true' "${RUNNER_TEMP:-/tmp}/pm-apply-status.json" >/dev/null 2>&1 || ok=false
fi

prereqs='[]'
if [ -f "${RUNNER_TEMP:-/tmp}/pm-apply-out.txt" ]; then
  prereqs=$(node -e '
    const fs = require("node:fs");
    const txt = fs.readFileSync(process.argv[1], "utf8");
    const start = txt.indexOf("{");
    let nums = [];
    if (start >= 0) {
      try {
        const obj = JSON.parse(txt.slice(start));
        nums = (obj.createdIssues || []).map((x) => x && x.number).filter((n) => Number.isInteger(n) && n > 0);
      } catch {}
    }
    process.stdout.write(JSON.stringify(nums));
  ' "${RUNNER_TEMP:-/tmp}/pm-apply-out.txt" 2>/dev/null || echo '[]')
fi

if [ "$ok" = "true" ]; then
  marker=$(jq -cn \
    --arg event "pm.done" \
    --argjson issue "$ISSUE" \
    --arg key "$IDEMPOTENCY_KEY" \
    --argjson run_id "$GITHUB_RUN_ID" \
    --argjson prereqs "$prereqs" \
    '{event:$event,issue:$issue,idempotency_key:$key,run_id:$run_id,prereqs:$prereqs}')
  summary="PM decompose completed (prereqs: $prereqs)."
else
  sig=$(printf 'pm-decompose:%s:%s:%s' "${PM_PLAN_RESULT:-unknown}" "${PM_PLAN_VALID:-unknown}" "${PM_APPLY_RESULT:-unknown}" | sha256sum | cut -c1-16)
  marker=$(jq -cn \
    --arg event "pm.failed" \
    --argjson issue "$ISSUE" \
    --arg key "$IDEMPOTENCY_KEY" \
    --argjson run_id "$GITHUB_RUN_ID" \
    --arg sig "$sig" \
    '{event:$event,issue:$issue,idempotency_key:$key,run_id:$run_id,signature:$sig}')
  summary="PM decompose failed (plan=${PM_PLAN_RESULT:-unknown}, valid=${PM_PLAN_VALID:-unknown}, apply=${PM_APPLY_RESULT:-unknown})."
fi

body=$(printf '<!-- harness-v3:report %s -->\n%s\n' "$marker" "$summary")
gh api -X POST "repos/$GH_REPO/issues/$ISSUE/comments" -f body="$body" >/dev/null
