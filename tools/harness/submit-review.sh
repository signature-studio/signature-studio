#!/usr/bin/env bash
# tools/harness/submit-review.sh
# Extracted, testable native GitHub PR review submitter replacing pr-review.yml 3,000-char inline script (HRN-15).
# Reuses tools/harness/mint-app-token.sh (unless SKIP_MINT_APP_TOKEN=1 for unit tests), submits native
# GitHub PR review (APPROVE or REQUEST_CHANGES) with idempotent 5x retry, and exits 0 on BOTH verdicts (GHS-15).
set -euo pipefail

: "${GH_REPO:?GH_REPO is required}"
: "${PR_NUMBER:?PR_NUMBER is required}"
: "${HEAD_SHA:?HEAD_SHA is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

script_dir=$(cd "$(dirname "$0")" && pwd)
review_in="${REVIEW_IN:-$RUNNER_TEMP/review-in}"
verdict_json="$review_in/verdict.json"
body_file="$review_in/review-body.md"

[ -f "$verdict_json" ] || { echo "submit-review: missing $verdict_json" >&2; exit 1; }
[ -f "$body_file" ] || { echo "submit-review: missing $body_file" >&2; exit 1; }

# Always mint fresh oc-pm App token in GitHub Actions (SKIP_MINT_APP_TOKEN is ignored when GITHUB_ACTIONS=true).
if [ "${GITHUB_ACTIONS:-}" = "true" ] || [ "${SKIP_MINT_APP_TOKEN:-0}" != "1" ]; then
  # shellcheck source=mint-app-token.sh
  . "$script_dir/mint-app-token.sh" --no-git-identity
fi

verdict=$(jq -er '.verdict' "$verdict_json")
case "$verdict" in
  APPROVE)
    event="APPROVE"
    expected_state="APPROVED"
    ;;
  REQUEST_CHANGES)
    event="REQUEST_CHANGES"
    expected_state="CHANGES_REQUESTED"
    ;;
  *)
    echo "submit-review: invalid verdict '$verdict'" >&2
    exit 1
    ;;
esac

payload_file="$RUNNER_TEMP/review-payload.json"
jq -Rs --arg c "$HEAD_SHA" --arg e "$event" '{commit_id: $c, event: $e, body: .}' "$body_file" > "$payload_file"

read -r -a delays <<< "${SUBMIT_REVIEW_RETRY_DELAYS:-2 4 8 12}"
t0=$(date -u -d '60 seconds ago' +%Y-%m-%dT%H:%M:%SZ)

submitted=0
for attempt in 1 2 3 4 5; do
  if [ "$attempt" -gt 1 ]; then
    if raw_rv=$(gh api --paginate "repos/$GH_REPO/pulls/$PR_NUMBER/reviews?per_page=100" 2>/dev/null) \
      && rv=$(jq -s '[.[][]]' <<<"$raw_rv" 2>/dev/null); then
      if jq -e --arg c "$HEAD_SHA" --arg s "$expected_state" --arg t "$t0" '
        any(.[]; .user.type == "Bot" and .user.login == "oc-pm-for-signature-studio[bot]" and .commit_id == $c and .state == $s and (.submitted_at // "") >= $t)
      ' >/dev/null <<<"$rv"; then
        submitted=1
        break
      fi
    fi
  fi
  if gh api -X POST "repos/$GH_REPO/pulls/$PR_NUMBER/reviews" --input "$payload_file" >/dev/null; then
    submitted=1
    break
  fi
  if [ "$attempt" -lt 5 ]; then
    sleep "${delays[$((attempt - 1))]:-0}"
  fi
done

if [ "$submitted" -ne 1 ]; then
  echo "submit-review: failed to submit $event review for PR #$PR_NUMBER after 5 attempts" >&2
  exit 1
fi

# Mirror non-APPROVE verdict onto the linked Issue (read from review-in/linked.txt) with idempotent ?since= dedupe
# so BridgeStateDO / PM workflows receive the changes-requested signal without relying on workflow failure (GHS-15).
if [ "$verdict" != "APPROVE" ] && [ -f "$review_in/linked.txt" ]; then
  linked=$(tr -d '[:space:]' < "$review_in/linked.txt" || true)
  if [[ "$linked" =~ ^[1-9][0-9]*$ ]]; then
    summary=$(jq -r '.summary // ""' "$verdict_json")
    pr_ref="PR #$PR_NUMBER (${HEAD_SHA:0:12})"
    cbody="<!-- harness-v3:llm-review:changes-requested --> Automated LLM Code Review requested changes on ${pr_ref}: ${summary}"
    commented=0
    for attempt in 1 2 3 4 5; do
      if [ "$attempt" -gt 1 ]; then
        if raw_cm=$(gh api --paginate "repos/$GH_REPO/issues/$linked/comments?since=${t0}&per_page=100" 2>/dev/null) \
          && cm=$(jq -s '[.[][]]' <<<"$raw_cm" 2>/dev/null); then
          if jq -e --arg p "$pr_ref" --arg t "$t0" '
            any(.[]; .user.type == "Bot" and .user.login == "oc-pm-for-signature-studio[bot]" and ((.body // "") | startswith("<!-- harness-v3:llm-review:changes-requested -->") and contains($p)) and (.created_at // "") >= $t)
          ' >/dev/null <<<"$cm"; then
            commented=1
            break
          fi
        fi
      fi
      if gh api -X POST "repos/$GH_REPO/issues/$linked/comments" -f body="$cbody" >/dev/null; then
        commented=1
        break
      fi
      if [ "$attempt" -lt 5 ]; then
        sleep "${delays[$((attempt - 1))]:-0}"
      fi
    done
    if [ "$commented" -ne 1 ]; then
      echo "submit-review: failed to post linked-issue #$linked changes-requested comment after 5 attempts" >&2
      exit 1
    fi
  fi
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  printf 'verdict=%s\nevent=%s\n' "$verdict" "$event" >> "$GITHUB_OUTPUT"
fi

echo "submit-review: submitted native PR review ($event) on PR #$PR_NUMBER (${HEAD_SHA:0:12})"
# GHS-15: exit 0 on BOTH APPROVE and REQUEST_CHANGES; native PR review event drives BridgeStateDO & auto-merge.
exit 0
