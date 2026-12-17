#!/usr/bin/env bash
# tools/harness/prepare-worker-branch.sh ISSUE BASE_BRANCH TIER FAILED_ATTEMPTS
# Prepares agent/issue-<ISSUE> on origin/<BASE_BRANCH>, preserves conflicts at refs/harness/prior-attempt,
# fetches PR reviews & failing check runs, and generates .handoff.md via tools/harness/worker-handoff.mjs.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
issue=${1:?usage: prepare-worker-branch.sh ISSUE BASE_BRANCH TIER FAILED_ATTEMPTS}
base_branch=${2:?BASE_BRANCH required}
tier=${3:?TIER required}
failed_attempts=${4:?FAILED_ATTEMPTS required}
: "${RUNNER_TEMP:?RUNNER_TEMP is required}" "${GH_REPO:?GH_REPO is required}"

[[ "$issue" =~ ^[1-9][0-9]*$ ]] || { echo "prepare-worker-branch: invalid issue: $issue" >&2; exit 2; }
[[ "$base_branch" =~ ^(main|agent/issue-[1-9][0-9]*)$ ]] || { echo "prepare-worker-branch: invalid base_branch: $base_branch" >&2; exit 2; }
branch="agent/issue-$issue"
[ "$base_branch" != "$branch" ] || { echo "prepare-worker-branch: base_branch cannot equal $branch" >&2; exit 2; }
[[ "$failed_attempts" =~ ^[0-9]+$ ]] || { echo "prepare-worker-branch: invalid failed_attempts: $failed_attempts" >&2; exit 2; }
case "$tier" in primary|slow) ;; *) echo "prepare-worker-branch: invalid tier: $tier" >&2; exit 2 ;; esac

git config user.name "signature-studio-worker[bot]"
git config user.email "signature-studio-worker[bot]@users.noreply.github.com"
git config commit.gpgsign false

gfetch() { git -c credential.helper= -c credential.helper='!gh auth git-credential' "$@"; }
[ "$base_branch" = "main" ] || gfetch fetch origin "refs/heads/$base_branch:refs/remotes/origin/$base_branch"
base_sha=$(git rev-parse "origin/$base_branch")
[ -n "${GITHUB_OUTPUT:-}" ] && printf 'base_sha=%s\n' "$base_sha" >> "$GITHUB_OUTPUT" || true

git update-ref -d refs/harness/prior-attempt 2>/dev/null || true
git checkout -B "$branch" "$base_sha"

conflict_detected=0
branch_up_to_date=0
prior_sha=""
prior_diff_stat=""
prior_fail_reason=""

remote_ref=$(gfetch ls-remote --heads origin "refs/heads/$branch")
if [ -n "$remote_ref" ]; then
  gfetch fetch origin "refs/heads/$branch:refs/remotes/origin/$branch"
  prior_sha=$(git rev-parse "origin/$branch")
  if git merge-base --is-ancestor "$base_sha" "$prior_sha"; then
    branch_up_to_date=1
  fi
  if git merge --no-edit --no-gpg-sign "origin/$branch"; then
    prior_diff_stat=$(git diff --stat "$base_sha...HEAD" || true)
  else
    conflict_detected=1
    conflict_files=$(git diff --name-only --diff-filter=U || true)
    git merge --abort || true
    git update-ref refs/harness/prior-attempt "$prior_sha"
    prior_diff_stat=$(git diff --stat "$base_sha...$prior_sha" 2>/dev/null || git show --stat --oneline "$prior_sha" || true)
    git checkout -B "$branch" "$base_sha"
    total_conflicts=$(awk 'NF { n++ } END { print n + 0 }' <<<"$conflict_files")
    listed_conflicts=$(awk 'NR <= 30 { print "- " $0 }' <<<"$conflict_files")
    [ -n "$listed_conflicts" ] || listed_conflicts="- (inspect refs/harness/prior-attempt)"
    prior_fail_reason=$(cat <<EOF
Merge conflict updating \`$branch\` (\`${prior_sha:0:12}\`) onto \`origin/$base_branch\` (\`${base_sha:0:12}\`).
Working tree reset cleanly to \`origin/$base_branch\`; prior commit preserved at \`refs/harness/prior-attempt\`.

Conflicted files ($total_conflicts):
$listed_conflicts
EOF
)
  fi
fi

pr_info=$(gh pr list --repo "$GH_REPO" --head "$branch" --state open --json number,headRefOid,isCrossRepository --jq '[.[] | select(.isCrossRepository == false)][0] | if . then "\(.number)\t\(.headRefOid // "")" else "" end' 2>/dev/null || true)
pr_num=${pr_info%%$'\t'*}
pr_head_sha=""
if [ -n "$pr_num" ] && [[ "$pr_info" == *$'\t'* ]]; then
  pr_head_sha=${pr_info#*$'\t'}
fi

echo '[]' > "$RUNNER_TEMP/pr-reviews.json"
echo '[]' > "$RUNNER_TEMP/pr-check-runs.json"
echo '[]' > "$RUNNER_TEMP/issue-comments.json"
gh api --paginate "repos/$GH_REPO/issues/$issue/comments?per_page=100" | jq -s '[.[][]]' > "$RUNNER_TEMP/issue-comments.json" 2>/dev/null || echo '[]' > "$RUNNER_TEMP/issue-comments.json"
job_logs_dir="$RUNNER_TEMP/ci-job-logs"
rm -rf "$job_logs_dir"
if [ -n "$pr_num" ]; then
  gh api --paginate "repos/$GH_REPO/pulls/$pr_num/reviews?per_page=100" | jq -s '[.[][]]' > "$RUNNER_TEMP/pr-reviews.json" 2>/dev/null || echo '[]' > "$RUNNER_TEMP/pr-reviews.json"
  if [ "$conflict_detected" -eq 0 ] && [[ "$pr_head_sha" =~ ^[0-9a-fA-F]{40}$ ]]; then
    gh api --paginate "repos/$GH_REPO/commits/$pr_head_sha/check-runs?per_page=100" | jq -s '[.[].check_runs[]?]' > "$RUNNER_TEMP/pr-check-runs.json" 2>/dev/null || echo '[]' > "$RUNNER_TEMP/pr-check-runs.json"
    mkdir -p "$job_logs_dir"
    while IFS= read -r jid; do
      [ -n "$jid" ] || continue
      gh api "repos/$GH_REPO/actions/jobs/$jid/logs" > "$job_logs_dir/$jid.log" 2>/dev/null || rm -f "$job_logs_dir/$jid.log"
    done < <(node "$script_dir/worker-handoff.mjs" select-failing-jobs "$RUNNER_TEMP/pr-check-runs.json" 3 || true)
  fi
fi

if [ "$conflict_detected" -eq 0 ] && [ -z "$prior_fail_reason" ]; then
  prior_fail_reason=$(node "$script_dir/worker-handoff.mjs" format-check-runs "$RUNNER_TEMP/pr-check-runs.json" "$pr_num" "$pr_head_sha" "$job_logs_dir")
fi

clean_merge="false"
allow_unchanged_pr_diff="false"
if [ -n "$remote_ref" ] && [ "$conflict_detected" -eq 0 ] && [ -z "$prior_fail_reason" ] && ! git diff --quiet "$base_sha...HEAD"; then
  if [ "${DISPATCH_REASON:-}" = "merge-conflict" ]; then
    if [ "$branch_up_to_date" -eq 0 ]; then
      clean_merge="true"
    else
      allow_unchanged_pr_diff="true"
    fi
  elif [ "${DISPATCH_REASON:-}" = "ci-failure" ]; then
    allow_unchanged_pr_diff="true"
  fi
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  printf 'clean_merge=%s\nallow_unchanged_pr_diff=%s\n' "$clean_merge" "$allow_unchanged_pr_diff" >> "$GITHUB_OUTPUT"
fi

if [ "$clean_merge" = "true" ]; then
  rm -f .handoff.md
  exit 0
fi

if [ "$conflict_detected" -eq 1 ] || [ -n "$prior_fail_reason" ] || [ "$failed_attempts" -gt 0 ] || [ -n "$pr_num" ]; then
  PRIOR_DIFF_STAT="$prior_diff_stat" \
  PRIOR_FAIL_REASON="$prior_fail_reason" \
  ALLOW_UNCHANGED_PR_DIFF="$allow_unchanged_pr_diff" \
    node "$script_dir/worker-handoff.mjs" handoff "$issue" "$((failed_attempts + 1))" "$tier" "$RUNNER_TEMP/pr-reviews.json" "$RUNNER_TEMP/issue-comments.json" > .handoff.md
fi
