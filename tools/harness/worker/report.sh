#!/usr/bin/env bash
# tools/harness/worker/report.sh
# Collects allowlisted files from isolated artifact download dirs (out / pr / review) into
# $RUNNER_TEMP/artifacts (preventing worker-forged open-pr.json / diff-review.json), skips
# commenting if the issue is closed, and invokes tools/harness/report-worker-attempt.sh as oc-worker.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
harness_dir=$(cd "$script_dir/.." && pwd)

: "${ISSUE:?ISSUE is required}"
: "${GH_REPO:?GH_REPO is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || { echo "report: invalid ISSUE: $ISSUE" >&2; exit 0; }

dl_dir="${DOWNLOAD_DIR:-$RUNNER_TEMP/dl}"
art_dir="${ARTIFACT_DIR:-$RUNNER_TEMP/artifacts}"
rm -rf "$art_dir"
mkdir -p "$art_dir"

copy_if_regular() {
  local src=$1 dst=$2
  [ -f "$src" ] && [ ! -L "$src" ] || return 0
  cp -- "$src" "$dst"
}

# Allowlist strictly by artifact trust boundary:
# - out (worker VM): meta.json + post-judge diagnostics only (never open-pr.json or diff-review.json)
# - pr (open-pr VM): passed via isolated PR_ARTIFACT_DIR ($dl_dir/pr)
# - review (diff-review VM): passed via isolated REVIEW_ARTIFACT_DIR ($dl_dir/review); diff-review.md supersedes worker copy
copy_if_regular "$dl_dir/out/meta.json" "$art_dir/meta.json"
copy_if_regular "$dl_dir/out/judge.txt" "$art_dir/judge.txt"
copy_if_regular "$dl_dir/out/agent-diag.txt" "$art_dir/agent-diag.txt"
copy_if_regular "$dl_dir/out/spec-error.txt" "$art_dir/spec-error.txt"
copy_if_regular "$dl_dir/out/diff-review.md" "$art_dir/diff-review.md"
copy_if_regular "$dl_dir/review/diff-review.md" "$art_dir/diff-review.md"

if [ "${SKIP_MINT_APP_TOKEN:-0}" != "1" ]; then
  # shellcheck source=../mint-app-token.sh
  . "$harness_dir/mint-app-token.sh" --no-git-identity
fi

issue_state=$(gh api "repos/$GH_REPO/issues/$ISSUE" --jq '.state // ""' 2>/dev/null || true)
if [ "$issue_state" = "closed" ]; then
  echo "report: issue #$ISSUE is closed; skipping outcome comment" >&2
  exit 0
fi

# Trusted live Merge Queue check (never inferred from worker-writable meta.json):
# when open-pr did not push a fresh commit and the same-repo PR on agent/issue-<N> is
# currently enrolled in GitHub Merge Queue, pass verified live metadata so
# report-worker-attempt.sh returns BridgeStateDO cleanly to InReview instead of spinning.
pr_pushed_ok="false"
if [ -f "$dl_dir/pr/open-pr.json" ] && [ ! -L "$dl_dir/pr/open-pr.json" ]; then
  if jq -e --argjson n "$ISSUE" '.issue == $n and .ok == true' "$dl_dir/pr/open-pr.json" >/dev/null 2>&1; then
    pr_pushed_ok="true"
  fi
fi

queued_pr=""
queued_sha=""
queued_state=""
queued_pos=""
if [ "$pr_pushed_ok" != "true" ]; then
  mq_json=$(node "$script_dir/mq-guard.mjs" "$GH_REPO" "$ISSUE" || printf '{"queued":false}')
  if jq -e '.queued == true and (.pr | type) == "number" and .pr > 0 and (.headSha | type) == "string" and (.headSha | test("^[0-9a-f]{40}$"))' <<<"$mq_json" >/dev/null 2>&1; then
    queued_pr=$(jq -r '.pr | tostring' <<<"$mq_json")
    queued_sha=$(jq -r '.headSha' <<<"$mq_json")
    queued_state=$(jq -r '.mqState // "UNKNOWN"' <<<"$mq_json")
    queued_pos=$(jq -r 'if .position == null then "" else (.position | tostring) end' <<<"$mq_json")
  fi
fi

ARTIFACT_DIR="$art_dir" \
  PR_ARTIFACT_DIR="$dl_dir/pr" \
  REVIEW_ARTIFACT_DIR="$dl_dir/review" \
  QUEUED_PR_NUMBER="$queued_pr" \
  QUEUED_PR_SHA="$queued_sha" \
  QUEUED_PR_STATE="$queued_state" \
  QUEUED_PR_POSITION="$queued_pos" \
  bash "$harness_dir/report-worker-attempt.sh"
