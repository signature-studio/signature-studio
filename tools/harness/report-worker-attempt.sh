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

[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || { echo "report-worker-attempt: invalid ISSUE: $ISSUE" >&2; exit 0; }

attempt="${ATTEMPT:-1}"
tier="${ROUTED_TIER:-primary}"
idempotency_key="${IDEMPOTENCY_KEY:-worker:${ISSUE}:${attempt}}"
run_id="${GITHUB_RUN_ID:-0}"
run_url="${RUN_URL:-https://github.com/${GH_REPO}/actions/runs/${run_id}}"
worker_res="${WORKER_RES:-failure}"
pr_res="${PR_RES:-skipped}"
review_res="${REVIEW_RES:-skipped}"
art_dir="${ARTIFACT_DIR:-$RUNNER_TEMP/artifacts}"
# Trust-boundary isolation (#1316/#1317): when flat single-artifact extraction places worker-writable
# meta.json directly at $art_dir root, never descend into $art_dir/agent-v3-{pr,review}-$ISSUE
# unless explicit PR_ARTIFACT_DIR / REVIEW_ARTIFACT_DIR were passed by the caller.
if [ -n "${PR_ARTIFACT_DIR+x}" ]; then
  pr_art_dir="$PR_ARTIFACT_DIR"
elif [ -e "$art_dir/meta.json" ] || [ -L "$art_dir/meta.json" ]; then
  pr_art_dir=""
else
  pr_art_dir="$art_dir/agent-v3-pr-${ISSUE}"
fi
if [ -n "${REVIEW_ARTIFACT_DIR+x}" ]; then
  review_art_dir="$REVIEW_ARTIFACT_DIR"
elif [ -e "$art_dir/meta.json" ] || [ -L "$art_dir/meta.json" ]; then
  review_art_dir=""
else
  review_art_dir="$art_dir/agent-v3-review-${ISSUE}"
fi
outcome_file="${OUTCOME_FILE:-$RUNNER_TEMP/outcome.json}"

[[ "$attempt" =~ ^[1-9][0-9]*$ ]] || attempt=1
[[ "$run_id" =~ ^[0-9]+$ ]] || run_id=0

# Trust-boundary isolation: worker-produced meta.json comes from $art_dir (or $art_dir/agent-v3-$ISSUE),
# while trusted open-pr.json and diff-review.json are read ONLY from their isolated stage directories
# (never from the worker-writable root $art_dir, preventing worker artifact forgery).
meta_file="$art_dir/meta.json"
if [ ! -f "$meta_file" ] && [ -f "$art_dir/agent-v3-${ISSUE}/meta.json" ]; then
  meta_file="$art_dir/agent-v3-${ISSUE}/meta.json"
fi
pr_file="$pr_art_dir/open-pr.json"
rev_file="$review_art_dir/diff-review.json"

worker_stage="infra"
agent_ok="false"
judge_ok="false"
export_ok="false"
if [ -f "$meta_file" ] && [ ! -L "$meta_file" ]; then
  if jq -e --argjson n "$ISSUE" '.issue == $n' "$meta_file" >/dev/null 2>&1; then
    worker_stage=$(jq -r 'if (.stage | type) == "string" and (.stage | length) > 0 then .stage else "infra" end' "$meta_file")
    agent_ok=$(jq -r 'if .agentOk == true then "true" else "false" end' "$meta_file")
    judge_ok=$(jq -r 'if .judgeOk == true then "true" else "false" end' "$meta_file")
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

# Strictly artifact-based fail-closed outcome (never infer success from workflow job conclusions).
event="worker.failed"
stage="$worker_stage"
queued_skip="false"
queued_head_sha=""
if [ "$worker_stage" = "export" ] && [ "$agent_ok" = "true" ] && [ "$judge_ok" = "true" ] && [ "$export_ok" = "true" ] && [ "$pr_ok" = "true" ] && [ "$rev_ok" = "true" ]; then
  event="worker.pr_opened"
  stage=""
elif [[ "${QUEUED_PR_NUMBER:-}" =~ ^[1-9][0-9]*$ ]] && [[ "${QUEUED_PR_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then
  # Verified live by trusted worker/report.sh against GitHub GraphQL mergeQueueEntry.
  event="worker.pr_opened"
  stage=""
  pr_num="$QUEUED_PR_NUMBER"
  queued_head_sha="$QUEUED_PR_SHA"
  queued_skip="true"
else
  if [ "$worker_stage" = "export" ] && [ "$agent_ok" != "true" ]; then
    stage="agent"
  elif [ "$worker_stage" = "export" ] && [ "$judge_ok" != "true" ]; then
    stage="judge"
  elif [ "$worker_stage" = "export" ] && [ "$export_ok" != "true" ]; then
    stage="agent"
  elif [ "$worker_stage" = "export" ] && [ "$pr_ok" = "true" ]; then
    stage="diff-review"
  elif [ "$worker_stage" = "export" ]; then
    stage="open-pr"
  fi
  if [ "$stage" = "spec" ] && { [ ! -s "$art_dir/spec-error.txt" ] || [ -L "$art_dir/spec-error.txt" ]; }; then
    stage="infra"
  fi
  case "$stage" in
    infra|spec|agent|judge|diff-review|open-pr) ;;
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
  if [ "$stage" = "spec" ] && [ -s "$art_dir/spec-error.txt" ] && [ ! -L "$art_dir/spec-error.txt" ]; then
    diag_src="$art_dir/spec-error.txt"
  elif [ "$stage" = "diff-review" ] && [ -s "$art_dir/diff-review.md" ] && [ ! -L "$art_dir/diff-review.md" ]; then
    diag_src="$art_dir/diff-review.md"
  elif [ "$stage" = "judge" ] && [ -s "$art_dir/judge.txt" ] && [ ! -L "$art_dir/judge.txt" ]; then
    diag_src="$art_dir/judge.txt"
  elif [ "$stage" = "agent" ] && [ -s "$art_dir/agent-diag.txt" ] && [ ! -L "$art_dir/agent-diag.txt" ]; then
    diag_src="$art_dir/agent-diag.txt"
  fi
  if [ -n "$diag_src" ]; then
    diag_text=$(node "$script_dir/worker-handoff.mjs" extract-judge-diag "$diag_src" 25 2000 || true)
  fi
  sig_src="${diag_src:-}"
  # agent-diag.txt is worker-influenced evidence only: zero-commit exits keep the fixed empty-input signature so
  # maxIdenticalFailures (L-134 / ADR-011) halts them exactly as before.
  [ "$sig_src" != "$art_dir/agent-diag.txt" ] || sig_src=""
  sig=$(node "$script_dir/worker-handoff.mjs" failure-sig "$stage" "$sig_src")
fi

# Build exact BridgeStateDO contract JSON (compact single line).
if [ "$event" = "worker.pr_opened" ]; then
  if [ "$queued_skip" = "true" ]; then
    report_json=$(jq -cn \
      --arg event "$event" \
      --argjson issue "$ISSUE" \
      --argjson attempt "$attempt" \
      --arg key "$idempotency_key" \
      --argjson run_id "$run_id" \
      --argjson pr "$pr_num" \
      --arg head_sha "$queued_head_sha" \
      '{event: $event, issue: $issue, attempt: $attempt, idempotency_key: $key, run_id: $run_id, pr: $pr, head_sha: $head_sha}')
    queued_state="${QUEUED_PR_STATE:-UNKNOWN}"
    queued_pos="${QUEUED_PR_POSITION:-}"
    human_summary="Worker attempt #${attempt} (tier=${tier}) skipped execution/push because PR #${pr_num} on \`agent/issue-${ISSUE}\` is already queued in Merge Queue (state=${queued_state}${queued_pos:+, position=${queued_pos}}); returning issue to In review. Run: ${run_url}"
  elif [[ "$pr_num" =~ ^[1-9][0-9]*$ ]]; then
    report_json=$(jq -cn \
      --arg event "$event" \
      --argjson issue "$ISSUE" \
      --argjson attempt "$attempt" \
      --arg key "$idempotency_key" \
      --argjson run_id "$run_id" \
      --argjson pr "$pr_num" \
      '{event: $event, issue: $issue, attempt: $attempt, idempotency_key: $key, run_id: $run_id, pr: $pr}')
    human_summary="Worker attempt #${attempt} (tier=${tier}) opened/updated PR${pr_num:+ #$pr_num} on \`agent/issue-${ISSUE}\` and passed Independent Diff-Review. Run: ${run_url}"
  else
    report_json=$(jq -cn \
      --arg event "$event" \
      --argjson issue "$ISSUE" \
      --argjson attempt "$attempt" \
      --arg key "$idempotency_key" \
      --argjson run_id "$run_id" \
      '{event: $event, issue: $issue, attempt: $attempt, idempotency_key: $key, run_id: $run_id}')
    human_summary="Worker attempt #${attempt} (tier=${tier}) opened/updated PR${pr_num:+ #$pr_num} on \`agent/issue-${ISSUE}\` and passed Independent Diff-Review. Run: ${run_url}"
  fi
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

gh_strip_http_headers() {
  awk '
    BEGIN { in_hdr = 0; started = 0; raw = 0 }
    {
      line = $0
      sub(/\r$/, "", line)
      if (NR == 1 && line !~ /^HTTP\/[0-9]+(\.[0-9]+)?[ \t]+[0-9][0-9][0-9]([ \t]|$)/) {
        raw = 1
      }
      if (raw) { print $0; next }
      if (!in_hdr && line ~ /^HTTP\/[0-9]+(\.[0-9]+)?[ \t]+[0-9][0-9][0-9]([ \t]|$)/) {
        in_hdr = 1
        next
      }
      if (in_hdr) {
        if (line == "") {
          in_hdr = 0
          if (started) printf "\n"
        }
        next
      }
      print $0
      started = 1
    }
  ' "$1"
}

gh_classify_failure() {
  local out_file=$1 err_file=$2 base=$3 max_delay=${REPORT_MAX_RETRY_DELAY:-60}
  local parsed status is_rl retry_after rl_reset target now_s reset_s delay
  parsed=$(awk -v out="$out_file" '
    BEGIN { in_hdr = 0; status = ""; err_status = ""; retry_after = ""; rl_rem = ""; rl_reset = ""; body_rl = 0; err_rl = 0 }
    FILENAME == out {
      line = $0
      sub(/\r$/, "", line)
      if (!in_hdr && line ~ /^HTTP\/[0-9]+(\.[0-9]+)?[ \t]+[0-9][0-9][0-9]([ \t]|$)/) {
        split(line, parts, /[ \t]+/)
        status = parts[2]
        retry_after = ""
        rl_rem = ""
        rl_reset = ""
        body_rl = 0
        in_hdr = 1
        next
      }
      if (in_hdr) {
        if (line == "") { in_hdr = 0; next }
        colon = index(line, ":")
        if (colon > 1) {
          k = tolower(substr(line, 1, colon - 1))
          v = substr(line, colon + 1)
          gsub(/^[ \t]+|[ \t]+$/, "", v)
          if (k == "retry-after") retry_after = v
          else if (k == "x-ratelimit-remaining") rl_rem = v
          else if (k == "x-ratelimit-reset") rl_reset = v
        }
        next
      }
      if (tolower(line) ~ /(^|[^a-z0-9_])rate([ \t\r\n]+|-)limit/) body_rl = 1
      next
    }
    {
      line = $0
      sub(/\r$/, "", line)
      if (tolower(line) ~ /(^|[^a-z0-9_])rate([ \t\r\n]+|-)limit/) err_rl = 1
      tmp = line
      while (match(tmp, /\(HTTP[ \t]+[0-9][0-9][0-9]\)/)) {
        seg = substr(tmp, RSTART, RLENGTH)
        sub(/^\(HTTP[ \t]+/, "", seg)
        sub(/\)$/, "", seg)
        err_status = seg
        tmp = substr(tmp, RSTART + RLENGTH)
      }
    }
    END {
      if (err_status != "" && (status == "" || status ~ /^2/)) {
        status = err_status
        retry_after = ""
        rl_rem = ""
        rl_reset = ""
        body_rl = 0
      }
      rl = 0
      if (status == "429") rl = 1
      else if (status == "403" && (retry_after != "" || rl_rem == "0" || body_rl == 1 || err_rl == 1)) rl = 1
      gsub(/[\r\n]/, " ", retry_after)
      gsub(/[\r\n]/, "", rl_reset)
      printf "%s\n%d\n%s\n%s\n", status, rl, retry_after, rl_reset
    }
  ' "$out_file" "$err_file")
  {
    IFS= read -r status || true
    IFS= read -r is_rl || true
    IFS= read -r retry_after || true
    IFS= read -r rl_reset || true
  } <<<"$parsed"

  if [ "$status" = "403" ] && [ "$is_rl" != "1" ]; then
    printf 'fail-fast 0 403\n'
    return 0
  fi

  if [ "$is_rl" = "1" ]; then
    target=""
    if [ -n "$retry_after" ]; then
      if [[ "$retry_after" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
        target=$(awk -v v="$retry_after" -v max="$max_delay" 'BEGIN { if (v + 0 >= max) { print max } else { n = int(v + 0); if (v + 0 > n) n++; print n } }')
      elif [[ ! "$retry_after" =~ ^-?[0-9]+(\.[0-9]+)?$ ]] && [[ "$retry_after" =~ ^[A-Za-z]{3},[[:space:]]+[0-9]{1,2}[[:space:]]+[A-Za-z]{3}[[:space:]]+[0-9]{4}[[:space:]]+[0-9]{2}:[0-9]{2}:[0-9]{2}[[:space:]]+GMT$ ]]; then
        if reset_s=$(date -u -d "$retry_after" +%s 2>/dev/null) && [[ "$reset_s" =~ ^[0-9]+$ ]]; then
          now_s=$(date -u +%s)
          target=$((reset_s - now_s))
          [ "$target" -ge 0 ] || target=0
        fi
      fi
    fi
    if [ -z "$target" ] && [[ "$rl_reset" =~ ^[0-9]+$ ]]; then
      if [ "${#rl_reset}" -gt 12 ]; then
        target=$max_delay
      else
        now_s=$(date -u +%s)
        target=$((rl_reset - now_s))
        [ "$target" -ge 0 ] || target=0
      fi
    fi
    delay=${target:-$base}
    if [ "$delay" -lt "$base" ]; then
      delay=$base
    elif [ "$delay" -gt "$max_delay" ]; then
      delay=$max_delay
    fi
    printf 'rate-limit %s %s\n' "$delay" "${status:-unknown}"
    return 0
  fi

  printf 'retry %s %s\n' "$base" "${status:-unknown}"
}

post_comment_idempotent() {
  local issue_num=$1 body=$2 key=$3 attempt=1 since_ts existing delay base_delay action="" status="" tmp err
  local delays=()
  read -r -a delays <<< "${REPORT_RETRY_DELAYS:-2 4 8 15 30 45 60}"
  local max_attempts=$((${#delays[@]} + 1))
  since_ts=$(date -u -d '60 seconds ago' +%Y-%m-%dT%H:%M:%SZ)
  tmp=$(mktemp "${RUNNER_TEMP:-/tmp}/gh-post.XXXXXX")
  err=$(mktemp "${RUNNER_TEMP:-/tmp}/gh-post-err.XXXXXX")

  while [ "$attempt" -lt "$max_attempts" ]; do
    base_delay=${delays[$((attempt - 1))]:-0}
    if [ "$attempt" -gt 1 ]; then
      : > "$tmp"
      : > "$err"
      if ! gh api --paginate -i "repos/$GH_REPO/issues/$issue_num/comments?since=${since_ts}&per_page=100" > "$tmp" 2> "$err"; then
        read -r action delay status <<<"$(gh_classify_failure "$tmp" "$err" "$base_delay")"
        if [ "$action" = "fail-fast" ]; then
          [ ! -s "$err" ] || cat "$err" >&2
          break
        fi
        if [ "$action" = "rate-limit" ]; then
          echo "post_comment_idempotent: rate-limited HTTP $status on comments lookup (attempt $attempt/$max_attempts); retrying in ${delay}s" >&2
        fi
        sleep "$delay"
        attempt=$((attempt + 1))
        continue
      fi
      if ! existing=$(gh_strip_http_headers "$tmp" | jq -s '[.[][]]' 2>/dev/null); then
        sleep "$base_delay"
        attempt=$((attempt + 1))
        continue
      fi
      if jq -e --arg key "$key" '
        any(.[];
          .user.type == "Bot"
          and .user.login == "oc-worker-for-signature-studio[bot]"
          and ((.body // "") | startswith("<!-- harness-v3:report ") and contains("\"idempotency_key\":\"" + $key + "\""))
        )
      ' >/dev/null <<<"$existing"; then
        rm -f "$tmp" "$err"
        return 0
      fi
    fi
    : > "$tmp"
    : > "$err"
    if gh api -X POST "repos/$GH_REPO/issues/$issue_num/comments" -f body="$body" -i > "$tmp" 2> "$err"; then
      rm -f "$tmp" "$err"
      return 0
    fi
    read -r action delay status <<<"$(gh_classify_failure "$tmp" "$err" "$base_delay")"
    if [ "$action" = "fail-fast" ]; then
      [ ! -s "$err" ] || cat "$err" >&2
      break
    fi
    if [ "$action" = "rate-limit" ]; then
      echo "post_comment_idempotent: rate-limited HTTP $status on comment post (attempt $attempt/$max_attempts); retrying in ${delay}s" >&2
    fi
    sleep "$delay"
    attempt=$((attempt + 1))
  done

  # Final attempt (or fail-fast natural propagation under `set -e`, with zero explicit return 1):
  # Whenever prior attempts ran or fail-fast fired, re-check idempotency via GET directly first
  # (propagating natural non-zero failure if GET/jq fails), then POST directly if absent so we
  # NEVER silently return 0 without posting AND NEVER duplicate an already-posted report.
  if [ "$attempt" -gt 1 ] || [ "$action" = "fail-fast" ]; then
    : > "$tmp"
    gh api --paginate -i "repos/$GH_REPO/issues/$issue_num/comments?since=${since_ts}&per_page=100" > "$tmp"
    existing=$(gh_strip_http_headers "$tmp" | jq -s '[.[][]]')
    if jq -e --arg key "$key" '
      any(.[];
        .user.type == "Bot"
        and .user.login == "oc-worker-for-signature-studio[bot]"
        and ((.body // "") | startswith("<!-- harness-v3:report ") and contains("\"idempotency_key\":\"" + $key + "\""))
      )
    ' >/dev/null <<<"$existing"; then
      rm -f "$tmp" "$err"
      return 0
    fi
  fi
  rm -f "$tmp" "$err"
  gh api -X POST "repos/$GH_REPO/issues/$issue_num/comments" -f body="$body" >/dev/null
}

if [ "${GITHUB_ACTIONS:-}" = "true" ] || [ "${SKIP_GH_POST:-0}" != "1" ]; then
  if [ "${GITHUB_ACTIONS:-}" = "true" ] || { [ "${SKIP_MINT_APP_TOKEN:-0}" != "1" ] && [ -z "${GH_CONFIG_DIR:-}" ]; }; then
    # shellcheck source=mint-app-token.sh
    . "$script_dir/mint-app-token.sh" --no-git-identity
  fi
  post_comment_idempotent "$ISSUE" "$comment_body" "$idempotency_key"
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
