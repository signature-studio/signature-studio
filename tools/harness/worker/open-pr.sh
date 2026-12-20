#!/usr/bin/env bash
# tools/harness/worker/open-pr.sh
# Runs in open-pr job on immutable main: mints oc-worker App token, validates issue is open
# and diff touches no locked harness paths, pushes agent/issue-<N> (NEVER main), and opens/updates PR.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
harness_dir=$(cd "$script_dir/.." && pwd)

: "${ISSUE:?ISSUE is required}"
: "${GH_REPO:?GH_REPO is required}"
: "${BASE_SHA:?BASE_SHA is required}"
: "${BASE_BRANCH:?BASE_BRANCH is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

fail_open_pr() {
  echo "$1" >&2
  mkdir -p "$RUNNER_TEMP/pr-out"
  if [[ "${ISSUE:-}" =~ ^[1-9][0-9]*$ ]]; then
    printf '{"issue":%s,"ok":false}\n' "$ISSUE" > "$RUNNER_TEMP/pr-out/open-pr.json"
  fi
  exit 0
}

[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || fail_open_pr "open-pr: invalid ISSUE: $ISSUE"
[[ "$BASE_SHA" =~ ^[0-9a-f]{40}$ ]] || fail_open_pr "open-pr: invalid BASE_SHA: $BASE_SHA"
branch="agent/issue-$ISSUE"
[[ "$BASE_BRANCH" =~ ^(main|agent/issue-[1-9][0-9]*)$ ]] && [ "$BASE_BRANCH" != "$branch" ] || \
  fail_open_pr "open-pr: invalid BASE_BRANCH: $BASE_BRANCH"

mkdir -p "$RUNNER_TEMP/pr-out"
printf '{"issue":%s,"ok":false}\n' "$ISSUE" > "$RUNNER_TEMP/pr-out/open-pr.json"

if [ "${SKIP_MINT_APP_TOKEN:-0}" != "1" ]; then
  # shellcheck source=../mint-app-token.sh
  . "$harness_dir/mint-app-token.sh"
fi

issue_json=$(gh api "repos/$GH_REPO/issues/$ISSUE")
issue_state=$(jq -r '.state // ""' <<<"$issue_json")
if [ "$issue_state" != "open" ]; then
  echo "open-pr: issue #$ISSUE is ${issue_state:-unknown} (not open); skipping push and PR creation"
  printf '{"issue":%s,"ok":false,"skipped":true}\n' "$ISSUE" > "$RUNNER_TEMP/pr-out/open-pr.json"
  exit 0
fi

if [ "$BASE_BRANCH" != "main" ]; then
  resolved_base=$(node "$harness_dir/resolve-base-branch.mjs" "$ISSUE")
  if [ "$BASE_BRANCH" != "$resolved_base" ]; then
    echo "::error::open-pr: stacked base mismatch (expected $BASE_BRANCH, live $resolved_base)"
    exit 0
  fi
  git fetch origin "refs/heads/$BASE_BRANCH:refs/remotes/origin/$BASE_BRANCH"
fi

git fetch origin "refs/heads/$branch:refs/remotes/origin/$branch" 2>/dev/null || true
git merge-base --is-ancestor "$BASE_SHA" "origin/$BASE_BRANCH"

title=$(jq -r '.title // ""' <<<"$issue_json" | tr '\r\n' '  ' | sed -E 's/\[(skip ci|ci skip|no[ _]ci|skip actions|actions skip)\]|skip-checks:[[:space:]]*true//gI')
[ -n "${title// /}" ] || title="Issue #$ISSUE"

git checkout -B "$branch" "$BASE_SHA"
git apply --3way --index "$RUNNER_TEMP/in/pr.patch"

staged_list="$RUNNER_TEMP/open-pr-staged-paths.z"
git diff --cached --no-renames --name-only -z > "$staged_list"
if grep -zqE '^\.github/(workflows|actions)/' "$staged_list"; then
  echo "::error::worker PRs must not modify .github/workflows or .github/actions"
  exit 0
fi
if grep -zqE '^\.opencode/' "$staged_list"; then
  echo "::error::worker PRs must not modify .opencode/"
  exit 0
fi
if grep -zqE '^(tools/harness|guard)/' "$staged_list"; then
  echo "::error::worker PRs must not modify tools/harness/ or guard/"
  exit 0
fi

git commit -m "$title (Closes #$ISSUE)"

pr_info=$(gh pr list --repo "$GH_REPO" --head "$branch" --state open \
  --json number,baseRefName,isCrossRepository \
  --jq '[.[] | select(.isCrossRepository == false)][0] | if . then "\(.number)\t\(.baseRefName)" else "" end')
existing=${pr_info%%$'\t'*}
cur_base=""
if [ -n "$existing" ] && [[ "$pr_info" == *$'\t'* ]]; then
  cur_base=${pr_info#*$'\t'}
fi

live_state=$(gh api "repos/$GH_REPO/issues/$ISSUE" --jq '.state // ""')
if [ "$live_state" != "open" ]; then
  echo "open-pr: issue #$ISSUE is ${live_state:-unknown} before push; skipping push and PR creation"
  printf '{"issue":%s,"ok":false,"skipped":true}\n' "$ISSUE" > "$RUNNER_TEMP/pr-out/open-pr.json"
  exit 0
fi

mq_json=$(node "$script_dir/mq-guard.mjs" "$GH_REPO" "$ISSUE" || printf '{"queued":false}')
if jq -e '.queued == true and (.pr | type) == "number" and .pr > 0' <<<"$mq_json" >/dev/null 2>&1; then
  mq_pr=$(jq -r '.pr | tostring' <<<"$mq_json")
  mq_sha=$(jq -r '.headSha // ""' <<<"$mq_json")
  mq_state=$(jq -r '.mqState // "UNKNOWN"' <<<"$mq_json")
  mq_pos=$(jq -r 'if .position == null then "?" else (.position | tostring) end' <<<"$mq_json")
  echo "open-pr: PR #${mq_pr} on $branch is already queued in Merge Queue (state=${mq_state}, position=${mq_pos}); skipping edit and push to avoid GH006"
  jq -cn \
    --argjson issue "$ISSUE" \
    --argjson pr "$mq_pr" \
    --arg head_sha "$mq_sha" \
    --arg mq_state "$mq_state" \
    '{issue: $issue, ok: false, skipped: true, reason: "pr_queued", pr: $pr, head_sha: $head_sha, mq_state: $mq_state}' \
    > "$RUNNER_TEMP/pr-out/open-pr.json"
  exit 0
fi

if [ -n "$existing" ] && [ "$cur_base" = "$BASE_BRANCH" ]; then
  gh pr edit "$existing" --repo "$GH_REPO" --title "$title" --body-file "$RUNNER_TEMP/pr-body.md"
fi

git push --force-with-lease origin "HEAD:refs/heads/$branch"

pr_num="$existing"
if [ -z "$existing" ]; then
  created_out=$(gh pr create --repo "$GH_REPO" --base "$BASE_BRANCH" --head "$branch" --title "$title" --body-file "$RUNNER_TEMP/pr-body.md")
  printf '%s\n' "$created_out"
  if [[ "$created_out" =~ /pull/([1-9][0-9]*) ]]; then
    pr_num="${BASH_REMATCH[1]}"
  fi
elif [ "$cur_base" != "$BASE_BRANCH" ]; then
  gh pr edit "$existing" --repo "$GH_REPO" --base "$BASE_BRANCH" --title "$title" --body-file "$RUNNER_TEMP/pr-body.md"
fi

if ! [[ "$pr_num" =~ ^[1-9][0-9]*$ ]]; then
  pr_num=$(gh pr list --repo "$GH_REPO" --head "$branch" --state open \
    --json number,isCrossRepository \
    --jq '[.[] | select(.isCrossRepository == false)][0].number // empty' || true)
fi

if [[ "$pr_num" =~ ^[1-9][0-9]*$ ]]; then
  printf '{"issue":%s,"ok":true,"pr":%s}\n' "$ISSUE" "$pr_num" > "$RUNNER_TEMP/pr-out/open-pr.json"
else
  printf '{"issue":%s,"ok":true}\n' "$ISSUE" > "$RUNNER_TEMP/pr-out/open-pr.json"
fi

if git fetch --no-tags origin "refs/heads/$BASE_BRANCH:refs/remotes/origin/$BASE_BRANCH"; then
  mt_rc=0
  git merge-tree --write-tree "origin/$BASE_BRANCH" HEAD >/dev/null 2>&1 || mt_rc=$?
  if [ "$mt_rc" -eq 1 ]; then
    echo "::warning::open-pr: PR #${pr_num:-?} on $branch conflicts with latest $BASE_BRANCH at creation"
  elif [ "$mt_rc" -ne 0 ]; then
    echo "::warning::open-pr: git merge-tree exited $mt_rc"
  fi
else
  echo "::warning::open-pr: failed to refresh origin/$BASE_BRANCH; skipping conflict check"
fi
