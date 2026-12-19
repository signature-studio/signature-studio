#!/usr/bin/env bash
# tools/harness/worker/post-diff-review.sh
# Mints oc-worker App token, posts diff-review comment on open PR, prints report, and exits with REVIEW_RC.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
harness_dir=$(cd "$script_dir/.." && pwd)

: "${ISSUE:?ISSUE is required}"
: "${GH_REPO:?GH_REPO is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${REVIEW_RC:?REVIEW_RC is required}"

[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || { echo "post-diff-review: invalid ISSUE: $ISSUE" >&2; exit 0; }
[[ "$REVIEW_RC" =~ ^[0-9]+$ ]] || { echo "post-diff-review: invalid REVIEW_RC: $REVIEW_RC" >&2; exit 0; }

# shellcheck source=../mint-app-token.sh
. "$harness_dir/mint-app-token.sh" --no-git-identity

pr=$(gh pr list --repo "$GH_REPO" --head "agent/issue-$ISSUE" --state open \
  --json number,isCrossRepository \
  --jq '[.[] | select(.isCrossRepository == false)][0].number // empty')
if [ -n "$pr" ]; then
  gh pr comment "$pr" --repo "$GH_REPO" --body-file "$RUNNER_TEMP/review.md" || true
fi

cat "$RUNNER_TEMP/review.md"
# Structured verdict is recorded in diff-review.json (ok=true|false) for report-worker-attempt.sh; exit 0.
exit 0
