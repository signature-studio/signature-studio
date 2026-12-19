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
  [ -n "${GITHUB_OUTPUT:-}" ] && printf 'ok=false\n' >> "$GITHUB_OUTPUT" || true
  exit 0
}
[[ "$PR_NUMBER" =~ ^[1-9][0-9]*$ ]] || skip_prepare "prepare-llm-review: invalid PR_NUMBER"
[[ "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]] || skip_prepare "prepare-llm-review: invalid HEAD_SHA"
review=$(cd "$(dirname "$0")" && pwd)/llm-review.mjs
mkdir -p "$RUNNER_TEMP/review-out" "$RUNNER_TEMP/chunks" "$RUNNER_TEMP/verdicts"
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

gh api "repos/$GH_REPO/pulls/$PR_NUMBER" \
  | jq 'if .user.login == "dependabot[bot]" then .body = "" else . end' > "$RUNNER_TEMP/pr.json"
linked=$(node "$review" linked-issue "$RUNNER_TEMP/pr.json" || true)
printf '%s' "$linked" > "$RUNNER_TEMP/review-out/linked.txt"
if [ -n "$linked" ]; then
  gh api "repos/$GH_REPO/issues/$linked" > "$RUNNER_TEMP/issue.json" || rm -f "$RUNNER_TEMP/issue.json"
fi
if ! gh api --paginate "repos/$GH_REPO/pulls/$PR_NUMBER/reviews?per_page=100" | jq -s '[.[][]]' > "$RUNNER_TEMP/prior-reviews.json"; then
  echo "prepare-llm-review: warning: failed to fetch prior reviews; continuing without history" >&2
  printf '[]\n' > "$RUNNER_TEMP/prior-reviews.json"
fi
git diff --stat "origin/$BASE_REF...FETCH_HEAD" > "$RUNNER_TEMP/diff-stat.txt"
git log --no-merges --oneline "origin/$BASE_REF..FETCH_HEAD" > "$RUNNER_TEMP/commits.txt"
node "$review" build-diff "origin/$BASE_REF" FETCH_HEAD "$RUNNER_TEMP/diff.patch"
node "$review" prepare-chunks "$RUNNER_TEMP/diff.patch" "$RUNNER_TEMP/chunks"
[ -n "${GITHUB_OUTPUT:-}" ] && printf 'ok=true\n' >> "$GITHUB_OUTPUT" || true
