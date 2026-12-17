#!/usr/bin/env bash
# tools/harness/report-worker-attempt.sh
# Emits a structured JSON outcome for BridgeStateDO (line-1 marker `<!-- harness-v3:report {json} -->`
# + $RUNNER_TEMP/outcome.json) and a concise human summary comment on the target Issue.
# Optionally posts signed HMAC-SHA256 JSON to BRIDGE_REPORT_URL when configured.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)

: "${GH_REPO:?GH_REPO is required}"
: "${ISSUE:?ISSUE is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || { echo "report-worker-attempt: invalid ISSUE: $ISSUE" >&2; exit 2; }

attempt="${ATTEMPT:-1}"
tier="${ROUTED_TIER:-primary}"
idempotency_key="${IDEMPOTENCY_KEY:-worker:${ISSUE}:${attempt}}"
run_id="${GITHUB_RUN_ID:-0}"
run_url="${RUN_URL:-https://github.com/${GH_REPO}/actions/runs/${run_id}}"
worker_res="${WORKER_RES:-failure}"
pr_res="${PR_RES:-skipped}"
review_res="${REVIEW_RES:-skipped}"
art_dir="${ARTIFACT_DIR:-$RUNNER_TEMP/artifacts}"
outcome_file="${OUTCOME_FILE:-$RUNNER_TEMP/outcome.json}"

[[ "$attempt" =~ ^[1-9][0-9]*$ ]] || attempt=1
[[ "$run_id" =~ ^[0-9]+$ ]] || run_id=0

meta_file="$art_dir/meta.json"
pr_file="$art_dir/open-pr.json"
rev_file="$art_dir/diff-review.json"

worker_stage="infra"
export_ok="false"
if [ -f "$meta_file" ] && [ ! -L "$meta_file" ]; then
  if jq -e --argjson n "$ISSUE" '.issue == $n' "$meta_file" >/dev/null 2>&1; then
    worker_stage=$(jq -r 'if (.stage | type) == "string" and (.stage | length) > 0 then .stage else "infra" end' "$meta_file")
    export_ok=$(jq -r 'if .exportOk == true then "true" else "false" end' "$meta_file")
  fi
fi

pr_ok="false"
pr_num=""
if [ -f "$pr_file" ] && [ ! -L "$pr_file" ]; then
  if jq -e --argjson n "$ISSUE" '.issue == $n and .ok == true' "$pr_file" >/dev/null 2>&1; then
    pr_ok="true"
    pr_num=$(jq -r 'if (.pr | type) == "number" then (.pr | tostring) else "" end' "$pr_file")
  fi
fi

rev_ok="false"
if [ -f "$rev_file" ] && [ ! -L "$rev_file" ]; then
  if jq -e --argjson n "$ISSUE" '.issue == $n and .ok == true' "$rev_file" >/dev/null 2>&1; then
    rev_ok="true"
  fi
fi

event="worker.failed"
stage="$worker_stage"
if [ "$worker_stage" = "export" ] && [ "$export_ok" = "true" ] && [ "$pr_ok" = "true" ] && [ "$rev_ok" = "true" ]; then
  event="worker.pr_opened"
  stage=""
elif [ "$worker_res" = "success" ] && [ "$pr_res" = "success" ] && [ "$review_res" = "success" ] && [ "$export_ok" = "true" ]; then
  event="worker.pr_opened"
  stage=""
else
  if [ "$worker_stage" = "export" ] && [ "$export_ok" = "true" ] && [ "$pr_ok" = "true" ]; then
    stage="diff-review"
  elif [ "$worker_stage" = "export" ] && [ "$export_ok" = "true" ]; then
    stage="open-pr"
  elif [ "$worker_res" = "success" ] && [ "$pr_res" != "success" ]; then
    stage="open-pr"
  elif [ "$worker_res" = "success" ] && [ "$pr_res" = "success" ] && [ "$review_res" != "success" ]; then
    stage="diff-review"
  fi
  case "$stage" in
    infra|agent|judge|diff-review|open-pr) ;;
    *) stage="agent" ;;
  esac
fi

if [ "$event" = "worker.pr_opened" ] && [ -z "$pr_num" ] && [ "${SKIP_GH_POST:-0}" != "1" ]; then
  pr_num=$(gh pr list --repo "$GH_REPO" --head "agent/issue-$ISSUE" --state open --json number,isCrossRepository --jq '[.[] | select(.isCrossRepository == false)][0].number // empty' 2>/dev/null || true)
fi

diag_text=""
sig=""
if [ "$event" = "worker.failed" ]; then
  diag_src=""
  if [ "$stage" = "diff-review" ] && [ -s "$art_dir/diff-review.md" ] && [ ! -L "$art_dir/diff-review.md" ]; then
    diag_src="$art_dir/diff-review.md"
  elif [ "$stage" = "judge" ] && [ -s "$art_dir/judge.txt" ] && [ ! -L "$art_dir/judge.txt" ]; then
    diag_src="$art_dir/judge.txt"
  fi
  if [ -n "$diag_src" ]; then
    diag_text=$(node "$script_dir/worker-handoff.mjs" extract-judge-diag "$diag_src" 25 2000 || true)
  fi
  sig=$(node "$script_dir/worker-handoff.mjs" failure-sig "$stage" "${diag_src:-}")
fi

# Build exact BridgeStateDO contract JSON (compact single line).
if [ "$event" = "worker.pr_opened" ]; then
  if [[ "$pr_num" =~ ^[1-9][0-9]*$ ]]; then
    report_json=$(jq -cn \
      --arg event "$event" \
      --argjson issue "$ISSUE" \
      --argjson attempt "$attempt" \
      --arg key "$idempotency_key" \
      --argjson run_id "$run_id" \
      --argjson pr "$pr_num" \
      '{event: $event, issue: $issue, attempt: $attempt, idempotency_key: $key, run_id: $run_id, pr: $pr}')
  else
    report_json=$(jq -cn \
      --arg event "$event" \
      --argjson issue "$ISSUE" \
      --argjson attempt "$attempt" \
      --arg key "$idempotency_key" \
      --argjson run_id "$run_id" \
      '{event: $event, issue: $issue, attempt: $attempt, idempotency_key: $key, run_id: $run_id}')
  fi
  human_summary="Worker attempt #${attempt} (tier=${tier}) opened/updated PR${pr_num:+ #$pr_num} on \`agent/issue-${ISSUE}\` and passed Independent Diff-Review. Run: ${run_url}"
else
  report_json=$(jq -cn \
    --arg event "$event" \
    --argjson issue "$ISSUE" \
    --argjson attempt "$attempt" \
    --arg key "$idempotency_key" \
    --argjson run_id "$run_id" \
    --arg stage "$stage" \
    --arg sig "$sig" \
    '{event: $event, issue: $issue, attempt: $attempt, idempotency_key: $key, run_id: $run_id, stage: $stage, signature: $sig}')
  human_summary="Worker attempt #${attempt} (tier=${tier}) failed at stage=\`${stage}\` (sig=\`${sig}\`, worker=${worker_res}, open-pr=${pr_res}, diff-review=${review_res}). Run: ${run_url}"
fi

mkdir -p "$(dirname "$outcome_file")"
printf '%s\n' "$report_json" > "$outcome_file"

comment_body="<!-- harness-v3:report ${report_json} -->
${human_summary}"
if [ -n "$diag_text" ]; then
  comment_body="${comment_body}

\`\`\`text
${diag_text}
\`\`\`"
fi

if [ "${SKIP_GH_POST:-0}" != "1" ]; then
  if [ "${SKIP_MINT_APP_TOKEN:-0}" != "1" ] && [ -z "${GH_CONFIG_DIR:-}" ]; then
    # shellcheck source=mint-app-token.sh
    . "$script_dir/mint-app-token.sh" --no-git-identity
  fi
  read -r -a delays <<< "${REPORT_RETRY_DELAYS:-2 4 8}"
  posted=0
  for i in 1 2 3 4; do
    if gh api -X POST "repos/$GH_REPO/issues/$ISSUE/comments" -f body="$comment_body" >/dev/null; then
      posted=1
      break
    fi
    if [ "$i" -lt 4 ]; then
      sleep "${delays[$((i - 1))]:-0}"
    fi
  done
  if [ "$posted" -ne 1 ]; then
    echo "report-worker-attempt: failed to post report comment on issue #$ISSUE" >&2
    exit 1
  fi
fi

# Optional future direct HMAC callback to BridgeStateDO POST /internal/report if configured.
if [ -n "${BRIDGE_REPORT_URL:-}" ] && [ -n "${BRIDGE_INTERNAL_SECRET:-}" ]; then
  sig_hdr=$(node "$script_dir/worker-handoff.mjs" sign-payload "$outcome_file")
  curl -fsS --max-time 15 -X POST "$BRIDGE_REPORT_URL" \
    -H "Content-Type: application/json" \
    -H "X-Bridge-Signature-256: $sig_hdr" \
    --data-binary "@$outcome_file" >/dev/null || echo "::warning::report-worker-attempt: optional BRIDGE_REPORT_URL POST failed" >&2
fi

printf '%s\n' "$report_json"
