#!/usr/bin/env bash
# tools/harness-v2/run-select-and-route.sh
# Selects eligible issues, applies L-113/L-117 non-halting 2-model routing, posts optional non-halting
# decompose-request and status:in-progress comments via minted oc-worker GitHub App credentials
# (GH_CONFIG_DIR from mint-app-token.sh), and writes claimed/routes to GITHUB_OUTPUT.
set -euo pipefail

: "${GH_REPO:?GH_REPO is required}"
: "${RUN_URL:?RUN_URL is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

gh_api_retry() {
  local attempt=1
  while true; do
    if gh "$@"; then return 0; fi
    if [ "$attempt" -ge 3 ]; then return 1; fi
    sleep $((attempt * 2))
    attempt=$((attempt + 1))
  done
}

post_comment_idempotent() {
  local issue_num=$1 prefix=$2 dedupe_token=$3 body=$4 attempt=1 existing post_trigger
  while true; do
    if [ "$attempt" -gt 1 ]; then
      if ! existing=$(gh api --paginate "repos/$GH_REPO/issues/$issue_num/comments?per_page=100" | jq -s '[.[][]]'); then
        if [ "$attempt" -ge 3 ]; then return 1; fi
        sleep $((attempt * 2))
        attempt=$((attempt + 1))
        continue
      fi
      post_trigger=$(jq -c '
        (to_entries | map(select(.value.user.type == "Bot" and .value.user.login == "oc-bridge-for-signature-studio[bot]" and ((.value.body // "") | contains("<!-- project-bridge:run")))) | last | .key // -1) as $idx |
        if $idx >= 0 then .[($idx + 1):] else . end
      ' <<<"$existing")
      if jq -e --arg pfx "$prefix" --arg tok "$dedupe_token" 'any(.[]; .user.type == "Bot" and .user.login == "oc-worker-for-signature-studio[bot]" and ((.body // "") | startswith($pfx) and contains($tok)))' >/dev/null <<<"$post_trigger"; then
        return 0
      fi
    fi
    if gh issue comment "$issue_num" --repo "$GH_REPO" --body "$body"; then return 0; fi
    if [ "$attempt" -ge 3 ]; then return 1; fi
    sleep $((attempt * 2))
    attempt=$((attempt + 1))
  done
}

sel=$(node tools/select-targets.mjs select)
targets=$(jq -c .targets <<<"$sel")
eligible="[]"
routes="{}"

for n in $(jq -r '.[]' <<<"$targets"); do
  [[ "$n" =~ ^[1-9][0-9]*$ ]] || { echo "run-select-and-route: invalid target issue: $n" >&2; exit 2; }
  gh_api_retry api "repos/$GH_REPO/issues/$n" > "$RUNNER_TEMP/issue-$n.json"
  gh_api_retry api --paginate "repos/$GH_REPO/issues/$n/comments?per_page=100" | jq -s '[.[][]]' > "$RUNNER_TEMP/comments-$n.json"
  dec=$(node tools/harness-v2/model-router.mjs route "$RUNNER_TEMP/issue-$n.json" "$RUNNER_TEMP/comments-$n.json")
  eligible=$(jq -c --argjson n "$n" '. + [$n]' <<<"$eligible")
  routes=$(jq -c --arg k "$n" --argjson v "$dec" '.[$k] = $v' <<<"$routes")
done

claimed="[]"
if [ "$eligible" != "[]" ]; then
  out=$(node tools/select-targets.mjs claim "$eligible")
  claimed=$(jq -c .claimed <<<"$out")
fi

for n in $(jq -r '.[]' <<<"$claimed"); do
  tier=$(jq -r --arg k "$n" '.[$k].tier' <<<"$routes")
  attempt=$(( $(jq -r --arg k "$n" '.[$k].failedAttempts' <<<"$routes") + 1 ))
  req_decomp=$(jq -r --arg k "$n" '.[$k].requestDecompose // false' <<<"$routes")
  if [ "$req_decomp" = "true" ]; then
    post_comment_idempotent "$n" "<!-- harness-v2:decompose-request -->" "<!-- harness-v2:decompose-request -->" "<!-- harness-v2:decompose-request --> Continuing on OPENCODE_MODEL after single-shot OPENCODE_MODEL_SLOW; requesting PM prerequisite check. Run: $RUN_URL"
  fi
  post_comment_idempotent "$n" "<!-- harness-v2:status:in-progress -->" "$RUN_URL" "<!-- harness-v2:status:in-progress --> Worker started (attempt $attempt, tier $tier). Run: $RUN_URL"
done

printf 'claimed=%s\nroutes=%s\n' "$claimed" "$routes" >> "$GITHUB_OUTPUT"
