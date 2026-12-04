#!/usr/bin/env bash
# tools/harness-v2/prepare-worker-branch.sh ISSUE BASE_BRANCH TIER FAILED_ATTEMPTS
# Prepares agent/issue-<ISSUE> on origin/<BASE_BRANCH>, preserves conflicts at refs/harness/prior-attempt, writes .handoff.md.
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

conflict_detected=0; prior_diff_stat=""; prior_fail_reason=""
remote_ref=$(gfetch ls-remote --heads origin "refs/heads/$branch")
if [ -n "$remote_ref" ]; then
  gfetch fetch origin "refs/heads/$branch:refs/remotes/origin/$branch"
  prior_sha=$(git rev-parse "origin/$branch")
  if git merge --no-edit --no-gpg-sign "origin/$branch"; then
    prior_diff_stat=$(git diff --stat "$base_sha...HEAD" || true)
  else
    conflict_detected=1
    conflict_files=$(git diff --name-only --diff-filter=U || true)
    [ -n "$conflict_files" ] || conflict_files=$(git status --porcelain | awk '$1 ~ /^(DD|AU|UD|UA|DU|AA|UU)$/ {print substr($0, 4)}' || true)
    git merge --abort || true
    git update-ref refs/harness/prior-attempt "$prior_sha"
    prior_diff_stat=$(git diff --stat "$base_sha...$prior_sha" 2>/dev/null || git show --stat --oneline "$prior_sha" || true)
    git checkout -B "$branch" "$base_sha"
    total_conflicts=0; listed_conflicts="- (unable to enumerate conflicted paths; inspect refs/harness/prior-attempt)"
    if [ -n "$conflict_files" ]; then
      total_conflicts=$(awk 'NF { n++ } END { print n + 0 }' <<<"$conflict_files")
      listed_conflicts=$(awk 'NR <= 30 { print "- " $0 }' <<<"$conflict_files")
      [ "$total_conflicts" -le 30 ] || listed_conflicts="${listed_conflicts}"$'\n'"- ... (+$((total_conflicts - 30)) more conflicted files)"
    fi
    prior_fail_reason=$(cat <<EOF
Merge conflict updating \`$branch\` (\`${prior_sha:0:12}\`) onto \`origin/$base_branch\` (\`${base_sha:0:12}\`).
Working tree reset cleanly to \`origin/$base_branch\`; prior commit preserved at \`refs/harness/prior-attempt\` (\`${prior_sha:0:12}\`).

Conflicted files ($total_conflicts):
$listed_conflicts

Recovery:
- \`git log --oneline "\$(git merge-base HEAD refs/harness/prior-attempt)..refs/harness/prior-attempt"\`
- \`git show refs/harness/prior-attempt:<path>\`
- Re-apply non-conflicting changes and resolve conflicted files cleanly on \`origin/$base_branch\`.
EOF
)
  fi
fi

if ! pr_num=$(gh pr list --repo "$GH_REPO" --head "$branch" --state open --json number,isCrossRepository --jq '[.[] | select(.isCrossRepository == false)][0].number // empty'); then
  echo "::warning::prepare-worker-branch: failed to query open PR for $branch; proceeding without PR review feedback" >&2
  pr_num=""
fi
echo '[]' > "$RUNNER_TEMP/pr-reviews.json"
if [ -n "$pr_num" ]; then
  if ! gh api --paginate "repos/$GH_REPO/pulls/$pr_num/reviews?per_page=100" | jq -s '[.[][]]' > "$RUNNER_TEMP/pr-reviews.json"; then
    echo "::warning::prepare-worker-branch: failed to fetch reviews for PR #$pr_num; proceeding without PR review feedback" >&2
    echo '[]' > "$RUNNER_TEMP/pr-reviews.json"
  fi
fi

comments_file="$RUNNER_TEMP/comments.json"
[ -f "$comments_file" ] || echo '[]' > "$comments_file"
should_handoff=$(node "$script_dir/model-router.mjs" should-handoff "$comments_file" "$RUNNER_TEMP/pr-reviews.json")
if [ "$conflict_detected" -eq 1 ] || [ "$failed_attempts" -gt 0 ] || [ "$should_handoff" = "true" ]; then
  PRIOR_DIFF_STAT="$prior_diff_stat" PRIOR_FAIL_REASON="$prior_fail_reason" \
    node "$script_dir/model-router.mjs" handoff "$issue" "$((failed_attempts + 1))" "$tier" "$comments_file" "$RUNNER_TEMP/pr-reviews.json" > .handoff.md
fi
