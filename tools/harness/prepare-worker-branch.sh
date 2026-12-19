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

fail_branch() {
  echo "$1" >&2
  [ -n "${GITHUB_OUTPUT:-}" ] && printf 'ok=false\n' >> "$GITHUB_OUTPUT" || true
  exit 0
}

[[ "$issue" =~ ^[1-9][0-9]*$ ]] || fail_branch "prepare-worker-branch: invalid issue: $issue"
[[ "$base_branch" =~ ^(main|agent/issue-[1-9][0-9]*)$ ]] || fail_branch "prepare-worker-branch: invalid base_branch: $base_branch"
branch="agent/issue-$issue"
[ "$base_branch" != "$branch" ] || fail_branch "prepare-worker-branch: base_branch cannot equal $branch"
[[ "$failed_attempts" =~ ^[0-9]+$ ]] || fail_branch "prepare-worker-branch: invalid failed_attempts: $failed_attempts"
case "$tier" in primary|slow) ;; *) fail_branch "prepare-worker-branch: invalid tier: $tier" ;; esac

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
    [ -n "$conflict_files" ] || conflict_files=$(git status --porcelain | awk '$1 ~ /^(DD|AU|UD|UA|DU|AA|UU)$/ {print substr($0, 4)}' || true)
    git merge --abort || true
    git update-ref refs/harness/prior-attempt "$prior_sha"
    prior_diff_stat=$(git diff --stat "$base_sha...$prior_sha" 2>/dev/null || git show --stat --oneline "$prior_sha" || true)
    git checkout -B "$branch" "$base_sha"
    total_conflicts=0
    listed_conflicts="- (unable to enumerate conflicted paths; inspect refs/harness/prior-attempt)"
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

# Fail-closed GitHub metadata tracking: ANY lookup failure disables clean_merge and allow_unchanged_pr_diff.
pr_meta_ok=1
if ! pr_info=$(gh pr list --repo "$GH_REPO" --head "$branch" --state open --json number,headRefOid,isCrossRepository --jq '[.[] | select(.isCrossRepository == false)][0] | if . then "\(.number)\t\(.headRefOid // "")" else "" end'); then
  echo "::warning::prepare-worker-branch: failed to query open PR for $branch; disabling clean_merge/allow_unchanged_pr_diff" >&2
  pr_info=""
  pr_meta_ok=0
fi
pr_num=${pr_info%%$'\t'*}
pr_head_sha=""
if [ -n "$pr_num" ] && [[ "$pr_info" == *$'\t'* ]]; then
  pr_head_sha=${pr_info#*$'\t'}
fi

comments_file="$RUNNER_TEMP/issue-comments.json"
echo '[]' > "$RUNNER_TEMP/pr-reviews.json"
echo '[]' > "$RUNNER_TEMP/pr-check-runs.json"
echo '[]' > "$comments_file"
if ! gh api --paginate "repos/$GH_REPO/issues/$issue/comments?per_page=100" | jq -s '[.[][]]' > "$comments_file"; then
  echo "::warning::prepare-worker-branch: failed to fetch issue #$issue comments; disabling clean_merge/allow_unchanged_pr_diff" >&2
  echo '[]' > "$comments_file"
  pr_meta_ok=0
fi

job_logs_dir="$RUNNER_TEMP/ci-job-logs"
rm -rf "$job_logs_dir"
if [ -n "$pr_num" ]; then
  if ! gh api --paginate "repos/$GH_REPO/pulls/$pr_num/reviews?per_page=100" | jq -s '[.[][]]' > "$RUNNER_TEMP/pr-reviews.json"; then
    echo "::warning::prepare-worker-branch: failed to fetch reviews for PR #$pr_num; disabling clean_merge/allow_unchanged_pr_diff" >&2
    echo '[]' > "$RUNNER_TEMP/pr-reviews.json"
    pr_meta_ok=0
  fi
  if [ "$conflict_detected" -eq 0 ]; then
    if [[ "$pr_head_sha" =~ ^[0-9a-fA-F]{40}$ ]]; then
      if ! gh api --paginate "repos/$GH_REPO/commits/$pr_head_sha/check-runs?per_page=100" | jq -s '[.[].check_runs[]?]' > "$RUNNER_TEMP/pr-check-runs.json"; then
        echo "::warning::prepare-worker-branch: failed to fetch check-runs for PR #$pr_num ($pr_head_sha); disabling clean_merge/allow_unchanged_pr_diff" >&2
        echo '[]' > "$RUNNER_TEMP/pr-check-runs.json"
        pr_meta_ok=0
      fi
    else
      pr_meta_ok=0
    fi
  fi
fi

if [ "$conflict_detected" -eq 0 ] && [ -z "$prior_fail_reason" ]; then
  failing_job_ids=$(node "$script_dir/worker-handoff.mjs" select-failing-jobs "$RUNNER_TEMP/pr-check-runs.json" 3 || true)
  if [ -n "$failing_job_ids" ]; then
    mkdir -p "$job_logs_dir"
    while IFS= read -r jid; do
      [[ "$jid" =~ ^[0-9]+$ ]] || continue
      tmp_log="$job_logs_dir/${jid}.raw"
      if gh api --allow-escape-sequences "repos/$GH_REPO/actions/jobs/$jid/logs" > "$tmp_log" 2>/dev/null; then
        tail -c 4194304 "$tmp_log" > "$job_logs_dir/${jid}.log" || cp "$tmp_log" "$job_logs_dir/${jid}.log"
      else
        echo "::warning::prepare-worker-branch: failed to fetch logs for failing job $jid; continuing with check summary only" >&2
      fi
      rm -f "$tmp_log"
    done <<< "$failing_job_ids"
  fi
  prior_fail_reason=$(node "$script_dir/worker-handoff.mjs" format-check-runs "$RUNNER_TEMP/pr-check-runs.json" "$pr_num" "$pr_head_sha" "$job_logs_dir")
  rm -rf "$job_logs_dir"
fi

clean_merge="false"
up_to_date_merge_recovery="false"
if [ -n "$remote_ref" ] && [ "$conflict_detected" -eq 0 ] && [ "$pr_meta_ok" -eq 1 ] && [ -z "$prior_fail_reason" ] && ! git diff --quiet "$base_sha...HEAD"; then
  if [ "$branch_up_to_date" -eq 1 ] && [ -n "$pr_num" ] && [ "$(node "$script_dir/worker-handoff.mjs" check-up-to-date-merge-recovery "$comments_file" "$RUNNER_TEMP/pr-reviews.json" "$RUNNER_TEMP/pr-check-runs.json" "$pr_head_sha")" = "true" ]; then
    up_to_date_merge_recovery="true"
  elif [ "$(node "$script_dir/worker-handoff.mjs" check-clean-merge "$comments_file" "$RUNNER_TEMP/pr-reviews.json" "$RUNNER_TEMP/pr-check-runs.json")" = "true" ]; then
    clean_merge="true"
  fi
fi

if [ "$up_to_date_merge_recovery" = "true" ] && [ -z "$prior_fail_reason" ]; then
  prior_fail_reason=$(cat <<EOF
Merge-conflict recovery/retry triggered for \`$branch\` (\`${prior_sha:0:12}\`, PR #$pr_num) while the branch is already up to date with \`origin/$base_branch\` (\`${base_sha:0:12}\`) with 0 git conflicts and no failing PR head checks (0 new commits from merging \`origin/$base_branch\`).

Action:
- Inspect recent failing \`merge_group\` workflow runs via \`gh run list --event merge_group\` (GitHub attaches \`merge_group\` check runs to the speculative merge-group commit SHA rather than \`${prior_sha:0:12}\`) for merge-queue-only test/build regressions, cache-key mismatches, or engine asset failures, and fix and commit any real defect cleanly.
- If local verification confirms there is no code defect and the rejection was purely transient or cache-warming related, leave a clean working tree and exit \`0\` so the harness runs full \`judge\` and pushes a fresh commit SHA without dummy edits.
EOF
)
fi

allow_unchanged_pr_diff="false"
if [ "$clean_merge" != "true" ] && [ -n "$remote_ref" ] && [ -n "$pr_num" ] && [ "$conflict_detected" -eq 0 ] && [ "$pr_meta_ok" -eq 1 ] && ! git diff --quiet "$base_sha...HEAD"; then
  if [ "$up_to_date_merge_recovery" = "true" ]; then
    allow_unchanged_pr_diff="true"
  elif [ "$(node "$script_dir/worker-handoff.mjs" check-ci-rerun-eligible "$comments_file" "$RUNNER_TEMP/pr-reviews.json" "$RUNNER_TEMP/pr-check-runs.json")" = "true" ]; then
    allow_unchanged_pr_diff="true"
  fi
fi

if [ "$clean_merge" = "true" ]; then
  rm -f .handoff.md
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'ok=true\nclean_merge=%s\nallow_unchanged_pr_diff=%s\n' "$clean_merge" "$allow_unchanged_pr_diff" >> "$GITHUB_OUTPUT"
  fi
  exit 0
fi

should_handoff=$(node "$script_dir/worker-handoff.mjs" should-handoff "$comments_file" "$RUNNER_TEMP/pr-reviews.json")
if [ "$conflict_detected" -eq 1 ] || [ -n "$prior_fail_reason" ] || [ "$failed_attempts" -gt 0 ] || [ "$should_handoff" = "true" ]; then
  PRIOR_DIFF_STAT="$prior_diff_stat" \
  PRIOR_FAIL_REASON="$prior_fail_reason" \
  ALLOW_UNCHANGED_PR_DIFF="$allow_unchanged_pr_diff" \
    node "$script_dir/worker-handoff.mjs" handoff "$issue" "$((failed_attempts + 1))" "$tier" "$comments_file" "$RUNNER_TEMP/pr-reviews.json" > .handoff.md
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  printf 'ok=true\nclean_merge=%s\nallow_unchanged_pr_diff=%s\n' "$clean_merge" "$allow_unchanged_pr_diff" >> "$GITHUB_OUTPUT"
fi
