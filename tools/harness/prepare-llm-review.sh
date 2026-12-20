#!/usr/bin/env bash
# tools/harness/prepare-llm-review.sh
# Stages inputs for tools/harness/run-llm-review.sh (review.yml `LLM Code Review` job, HRN-15):
# fetches the PR head (must equal HEAD_SHA) and its base, writes pr.json / linked issue / prior reviews /
# diff stat / commits, and splits the diff into $RUNNER_TEMP/chunks. Runs from a trusted `main` checkout.
# Env: GH_REPO PR_NUMBER HEAD_SHA BASE_REF GH_TOKEN RUNNER_TEMP
set -euo pipefail
if [ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}${ACTIONS_ID_TOKEN_REQUEST_URL+x}" ]; then
  exec env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL bash --noprofile --norc -eo pipefail "$0" "$@"
fi
: "${GH_REPO:?}" "${PR_NUMBER:?}" "${HEAD_SHA:?}" "${BASE_REF:?}" "${RUNNER_TEMP:?}"
skip_prepare() {
  echo "$1" >&2
  rm -f "$RUNNER_TEMP/chunks/manifest.json"
  exit 0
}
[[ "$GH_REPO" =~ ^[^/[:space:]]+/[^/[:space:]]+$ ]] || skip_prepare "prepare-llm-review: invalid GH_REPO"
[[ "$PR_NUMBER" =~ ^[1-9][0-9]*$ ]] || skip_prepare "prepare-llm-review: invalid PR_NUMBER"
[[ "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]] || skip_prepare "prepare-llm-review: invalid HEAD_SHA"
review=$(cd "$(dirname "$0")" && pwd)/llm-review.mjs
mkdir -p "$RUNNER_TEMP/review-out" "$RUNNER_TEMP/chunks" "$RUNNER_TEMP/verdicts"
api_tmp=$(mktemp -d "$RUNNER_TEMP/prepare-api.XXXXXX")
cleanup_api_tmp() { rm -rf "$api_tmp"; }
trap cleanup_api_tmp EXIT

read -r -a retry_delays <<< "${PREPARE_REVIEW_RETRY_DELAYS:-2 4 8 12}"
max_rest_attempts=$((${#retry_delays[@]} + 1))
repo_owner=${GH_REPO%%/*}
repo_name=${GH_REPO#*/}

is_non_retryable_http() {
  grep -qE 'HTTP 4(0[0134]|22)\b' "$1" 2>/dev/null
}

# Buffers `gh api` output (never pipes raw output directly to jq), validates JSON via `jq -e`,
# and retries with bounded backoff on HTTP 5xx / network / non-JSON responses.
# L-138 compliant: never uses explicit non-zero `exit` or `return`.
REST_FETCH_OK=0
REST_LAST_ERR=""
fetch_rest_json() {
  local out_file=$1 jq_valid=$2 jq_slurp=$3
  shift 3
  local err_file="$api_tmp/rest.err"
  local attempt=1 rc=0 delay=0
  REST_FETCH_OK=0
  REST_LAST_ERR=""
  while [ "$attempt" -le "$max_rest_attempts" ]; do
    rm -f "$out_file" "$err_file"
    rc=0
    gh api "$@" > "$out_file" 2> "$err_file" || rc=$?
    if [ "$rc" -eq 0 ] && [ -s "$out_file" ]; then
      if [ "$jq_slurp" = "1" ]; then
        if jq -es "$jq_valid" "$out_file" >/dev/null 2>&1; then
          REST_FETCH_OK=1
          return 0
        fi
      else
        if jq -e "$jq_valid" "$out_file" >/dev/null 2>&1; then
          REST_FETCH_OK=1
          return 0
        fi
      fi
      REST_LAST_ERR="invalid or unexpected JSON response"
    else
      REST_LAST_ERR=$(head -n 1 "$err_file" 2>/dev/null || true)
      [ -n "$REST_LAST_ERR" ] || REST_LAST_ERR="gh api exited $rc"
    fi
    if [ "$rc" -ne 0 ] && is_non_retryable_http "$err_file"; then
      break
    fi
    if [ "$attempt" -lt "$max_rest_attempts" ]; then
      delay="${retry_delays[$((attempt - 1))]:-0}"
      if [ "$delay" != "0" ]; then
        sleep "$delay"
      fi
    fi
    attempt=$((attempt + 1))
  done
  rm -f "$out_file"
  return 0
}

GQL_FETCH_OK=0
GQL_NON_RETRYABLE=0
fetch_graphql_normalized() {
  local out_file=$1 jq_filter=$2 query=$3 number_val=$4 max_gql=${5:-3}
  local raw_file="$api_tmp/gql.raw" err_file="$api_tmp/gql.err"
  local attempt=1 rc=0 delay=0
  GQL_FETCH_OK=0
  GQL_NON_RETRYABLE=0
  while [ "$attempt" -le "$max_gql" ]; do
    rm -f "$raw_file" "$err_file" "$out_file"
    rc=0
    gh api graphql \
      -f "owner=$repo_owner" \
      -f "name=$repo_name" \
      -F "number=$number_val" \
      -f "query=$query" > "$raw_file" 2> "$err_file" || rc=$?
    if [ "$rc" -eq 0 ] && [ -s "$raw_file" ] \
      && jq -e "$jq_filter" "$raw_file" > "$out_file" 2>/dev/null; then
      GQL_FETCH_OK=1
      return 0
    fi
    rm -f "$out_file"
    if [ "$rc" -ne 0 ] && is_non_retryable_http "$err_file"; then
      GQL_NON_RETRYABLE=1
      break
    fi
    if [ "$attempt" -lt "$max_gql" ]; then
      delay="${retry_delays[$((attempt - 1))]:-0}"
      if [ "$delay" != "0" ]; then
        sleep "$delay"
      fi
    fi
    attempt=$((attempt + 1))
  done
  return 0
}

gfetch() { git -c "credential.helper=!gh auth git-credential" fetch --no-tags origin "$@"; }

case "$BASE_REF" in
  main) ;;
  agent/issue-*)
    [[ "$BASE_REF" =~ ^agent/issue-[1-9][0-9]*$ ]] || skip_prepare "prepare-llm-review: invalid BASE_REF: $BASE_REF"
    gfetch "refs/heads/$BASE_REF:refs/remotes/origin/$BASE_REF"
    ;;
  *) skip_prepare "prepare-llm-review: unsupported BASE_REF: $BASE_REF" ;;
esac
gfetch "refs/pull/$PR_NUMBER/head"
test "$(git rev-parse FETCH_HEAD)" = "$HEAD_SHA" || skip_prepare "prepare-llm-review: PR head moved"

pr_rest_raw="$api_tmp/pr-rest.json"
fetch_rest_json "$pr_rest_raw" 'type == "object" and (.number | type) == "number" and (.head | type) == "object" and (.base | type) == "object"' 0 "repos/$GH_REPO/pulls/$PR_NUMBER"
if [ "$REST_FETCH_OK" -eq 1 ]; then
  jq 'if (.user.login // "") == "dependabot[bot]" then .body = "" else . end' "$pr_rest_raw" > "$RUNNER_TEMP/pr.json"
else
  echo "prepare-llm-review: warning: REST pulls/$PR_NUMBER failed after retries ($REST_LAST_ERR); falling back to GraphQL" >&2
  pr_gql_query='query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { number title body state isDraft headRefName headRefOid headRepository { nameWithOwner } baseRefName baseRepository { nameWithOwner } author { login __typename } } } }'
  pr_gql_jq='select(((.errors // []) | length) == 0) | .data.repository.pullRequest | select(type == "object" and (.number | type) == "number" and (.headRefName | type) == "string" and (.baseRefName | type) == "string") | ((.author // {}) | if .__typename == "Bot" and ((.login // "") | length > 0) and ((.login // "") | endswith("[bot]") | not) then "\(.login)[bot]" else (.login // "") end) as $login | { number: .number, title: (.title // ""), body: (if $login == "dependabot[bot]" then "" else (.body // "") end), state: ((.state // "") | ascii_downcase | if . == "merged" then "closed" else . end), draft: (.isDraft // false), user: { login: $login, type: (.author.__typename // "User") }, head: { ref: .headRefName, sha: (.headRefOid // ""), repo: (if .headRepository.nameWithOwner then { full_name: .headRepository.nameWithOwner } else null end) }, base: { ref: .baseRefName, repo: (if .baseRepository.nameWithOwner then { full_name: .baseRepository.nameWithOwner } else null end) } }'
  fetch_graphql_normalized "$RUNNER_TEMP/pr.json" "$pr_gql_jq" "$pr_gql_query" "$PR_NUMBER" 2
  if [ "$GQL_FETCH_OK" -ne 1 ]; then
    # Final unguarded attempt lets genuine gh/jq failure propagate naturally under set -e (L-138).
    if [ "$GQL_NON_RETRYABLE" -ne 1 ]; then
      delay="${retry_delays[1]:-0}"
      if [ "$delay" != "0" ]; then
        sleep "$delay"
      fi
    fi
    pr_gql_final="$api_tmp/pr-gql-final.json"
    gh api graphql \
      -f "owner=$repo_owner" \
      -f "name=$repo_name" \
      -F "number=$PR_NUMBER" \
      -f "query=$pr_gql_query" > "$pr_gql_final"
    jq -e "$pr_gql_jq" "$pr_gql_final" > "$RUNNER_TEMP/pr.json"
  fi
fi

linked=$(node "$review" linked-issue "$RUNNER_TEMP/pr.json" || true)
printf '%s' "$linked" > "$RUNNER_TEMP/review-out/linked.txt"
if [ -n "$linked" ]; then
  issue_rest_raw="$api_tmp/issue-rest.json"
  fetch_rest_json "$issue_rest_raw" 'type == "object" and (.number | type) == "number"' 0 "repos/$GH_REPO/issues/$linked"
  if [ "$REST_FETCH_OK" -eq 1 ]; then
    cp "$issue_rest_raw" "$RUNNER_TEMP/issue.json"
  else
    echo "prepare-llm-review: warning: REST issues/$linked failed ($REST_LAST_ERR); trying GraphQL fallback" >&2
    issue_gql_query='query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { number title body state } } }'
    issue_gql_jq='select(((.errors // []) | length) == 0) | .data.repository.issue | select(type == "object" and (.number | type) == "number") | { number: .number, title: (.title // ""), body: (.body // ""), state: ((.state // "") | ascii_downcase) }'
    fetch_graphql_normalized "$RUNNER_TEMP/issue.json" "$issue_gql_jq" "$issue_gql_query" "$linked"
    if [ "$GQL_FETCH_OK" -ne 1 ]; then
      echo "prepare-llm-review: warning: failed to fetch linked issue #$linked; continuing without issue context" >&2
      rm -f "$RUNNER_TEMP/issue.json"
    fi
  fi
fi

reviews_rest_raw="$api_tmp/reviews-rest.json"
fetch_rest_json "$reviews_rest_raw" 'length > 0 and all(.[]; type == "array")' 1 --paginate "repos/$GH_REPO/pulls/$PR_NUMBER/reviews?per_page=100"
if [ "$REST_FETCH_OK" -eq 1 ]; then
  jq -s '[.[][]]' "$reviews_rest_raw" > "$RUNNER_TEMP/prior-reviews.json"
else
  echo "prepare-llm-review: warning: REST pulls/$PR_NUMBER/reviews failed ($REST_LAST_ERR); trying GraphQL fallback" >&2
  reviews_gql_query='query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviews(last: 100) { nodes { author { login __typename } commit { oid } state submittedAt body } } } } }'
  reviews_gql_jq='select(((.errors // []) | length) == 0) | .data.repository.pullRequest.reviews.nodes | select(type == "array") | map(((.author // {}) | if .__typename == "Bot" and ((.login // "") | length > 0) and ((.login // "") | endswith("[bot]") | not) then "\(.login)[bot]" else (.login // "") end) as $login | { user: { type: (.author.__typename // "User"), login: $login }, commit_id: (.commit.oid // ""), state: (.state // ""), submitted_at: (.submittedAt // ""), body: (.body // "") })'
  fetch_graphql_normalized "$RUNNER_TEMP/prior-reviews.json" "$reviews_gql_jq" "$reviews_gql_query" "$PR_NUMBER"
  if [ "$GQL_FETCH_OK" -ne 1 ]; then
    echo "prepare-llm-review: warning: failed to fetch prior reviews; continuing without history" >&2
    printf '[]\n' > "$RUNNER_TEMP/prior-reviews.json"
  fi
fi
git diff --stat "origin/$BASE_REF...FETCH_HEAD" > "$RUNNER_TEMP/diff-stat.txt"
git log --no-merges --oneline "origin/$BASE_REF..FETCH_HEAD" > "$RUNNER_TEMP/commits.txt"
node "$review" build-diff "origin/$BASE_REF" FETCH_HEAD "$RUNNER_TEMP/diff.patch"
node "$review" prepare-chunks "$RUNNER_TEMP/diff.patch" "$RUNNER_TEMP/chunks"
