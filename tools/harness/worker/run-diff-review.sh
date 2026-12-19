#!/usr/bin/env bash
# tools/harness/worker/run-diff-review.sh
# Runs immutable-main diff-review.mjs --strict with zero App secrets and emits review-out artifact.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
harness_dir=$(cd "$script_dir/.." && pwd)

: "${ISSUE:?ISSUE is required}"
: "${GH_REPO:?GH_REPO is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

skip_diff_review() {
  echo "$1" >&2
  mkdir -p "$RUNNER_TEMP/review-out"
  if [[ "${ISSUE:-}" =~ ^[1-9][0-9]*$ ]]; then
    printf '{"issue":%s,"ok":false}\n' "$ISSUE" > "$RUNNER_TEMP/review-out/diff-review.json"
  fi
  printf 'ran=false\nrc=0\nbase_branch=\nhas_docs=false\n' >> "$GITHUB_OUTPUT"
  : > "$RUNNER_TEMP/review.md"
  exit 0
}

[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || skip_diff_review "run-diff-review: invalid ISSUE: $ISSUE"

pr_meta="$RUNNER_TEMP/pr-in/open-pr.json"
if [ ! -f "$pr_meta" ] || [ -L "$pr_meta" ]; then
  skip_diff_review "::error::diff-review: missing open-pr.json artifact for issue #$ISSUE (fail-closed)"
fi

if ! jq -e --argjson n "$ISSUE" '(.issue == $n) and (.ok == true)' "$pr_meta" >/dev/null 2>&1; then
  echo "diff-review: issue #$ISSUE did not open PR; skipping"
  printf 'ran=false\nrc=0\nbase_branch=\nhas_docs=false\n' >> "$GITHUB_OUTPUT"
  : > "$RUNNER_TEMP/review.md"
  exit 0
fi

branch="agent/issue-$ISSUE"
issue_json=$(gh api "repos/$GH_REPO/issues/$ISSUE")
issue_state=$(jq -r '.state // ""' <<<"$issue_json")
if [ "$issue_state" != "open" ]; then
  echo "diff-review: issue #$ISSUE is ${issue_state:-unknown} (not open); skipping"
  printf 'ran=false\nrc=0\nbase_branch=\nhas_docs=false\n' >> "$GITHUB_OUTPUT"
  : > "$RUNNER_TEMP/review.md"
  exit 0
fi

base_branch=$(gh pr list --repo "$GH_REPO" --head "$branch" --state open \
  --json baseRefName,isCrossRepository \
  --jq '[.[] | select(.isCrossRepository == false)][0].baseRefName // empty')
if ! [[ "$base_branch" =~ ^(main|agent/issue-[1-9][0-9]*)$ ]] || [ "$base_branch" = "$branch" ]; then
  skip_diff_review "diff-review: missing or invalid open same-repo PR base branch: $base_branch"
fi

gfetch() { git -c credential.helper= -c credential.helper='!gh auth git-credential' "$@"; }
[ "$base_branch" = "main" ] || gfetch fetch origin "refs/heads/$base_branch:refs/remotes/origin/$base_branch"
gfetch fetch origin "refs/heads/$branch:refs/remotes/origin/$branch"

jq -r '"\(.title // "")\n\n\(.body // "")"' <<<"$issue_json" > "$RUNNER_TEMP/spec.md"

rc=0
node "$harness_dir/diff-review.mjs" \
  --base "origin/$base_branch" \
  --head "origin/$branch" \
  --head-ref "$branch" \
  --spec "$RUNNER_TEMP/spec.md" \
  --issue-body-file "$RUNNER_TEMP/spec.md" \
  --strict > "$RUNNER_TEMP/review.md" || rc=$?

mkdir -p "$RUNNER_TEMP/review-out"
printf '{"issue":%s,"ok":%s}\n' "$ISSUE" "$([ "$rc" -eq 0 ] && echo true || echo false)" > "$RUNNER_TEMP/review-out/diff-review.json"
cp "$RUNNER_TEMP/review.md" "$RUNNER_TEMP/review-out/diff-review.md"

md_targets=$(node "$harness_dir/doc-lint.mjs" --list --changed-against "origin/$base_branch" --head "origin/$branch" || true)
has_docs=false
[ -n "$md_targets" ] && has_docs=true

printf 'ran=true\nrc=%s\nbase_branch=%s\nhas_docs=%s\n' "$rc" "$base_branch" "$has_docs" >> "$GITHUB_OUTPUT"
