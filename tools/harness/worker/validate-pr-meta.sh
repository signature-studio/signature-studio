#!/usr/bin/env bash
# tools/harness/worker/validate-pr-meta.sh
# Runs in open-pr job on immutable main with zero secrets: validates worker export artifacts
# and formats PR body via tools/harness/format-pr-body.sh.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
harness_dir=$(cd "$script_dir/.." && pwd)

: "${ISSUE:?ISSUE is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

fail_meta() {
  echo "$1" >&2
  mkdir -p "$RUNNER_TEMP/pr-out"
  if [[ "${ISSUE:-}" =~ ^[1-9][0-9]*$ ]]; then
    printf '{"issue":%s,"ok":false}\n' "$ISSUE" > "$RUNNER_TEMP/pr-out/open-pr.json"
  fi
  printf 'ready=false\n' >> "$GITHUB_OUTPUT"
  exit 0
}

[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || fail_meta "validate-pr-meta: invalid ISSUE: $ISSUE"

mkdir -p "$RUNNER_TEMP/pr-out"
printf '{"issue":%s,"ok":false}\n' "$ISSUE" > "$RUNNER_TEMP/pr-out/open-pr.json"

in_dir="$RUNNER_TEMP/in"
if [ -L "$in_dir/meta.json" ] || [ -L "$in_dir/pr.patch" ] || [ -L "$in_dir/base-sha.txt" ] || [ -L "$in_dir/base-branch.txt" ] || \
   ! jq -e --argjson n "$ISSUE" '(.issue == $n) and (.stage == "export") and (.agentOk == true) and (.judgeOk == true) and (.exportOk == true)' "$in_dir/meta.json" >/dev/null 2>&1 || \
   [ ! -s "$in_dir/pr.patch" ] || [ ! -s "$in_dir/base-sha.txt" ] || [ ! -s "$in_dir/base-branch.txt" ]; then
  echo "open-pr: issue #$ISSUE did not reach completed export stage; skipping"
  printf '{"issue":%s,"ok":false,"skipped":true}\n' "$ISSUE" > "$RUNNER_TEMP/pr-out/open-pr.json"
  echo "ready=false" >> "$GITHUB_OUTPUT"
  exit 0
fi

base=$(cat "$in_dir/base-sha.txt")
base_branch=$(cat "$in_dir/base-branch.txt")
branch="agent/issue-$ISSUE"

if ! [[ "$base" =~ ^[0-9a-f]{40}$ ]] || ! [[ "$base_branch" =~ ^(main|agent/issue-[1-9][0-9]*)$ ]] || [ "$base_branch" = "$branch" ]; then
  echo "::error::invalid base metadata ($base_branch @ $base)"
  printf 'ready=false\n' >> "$GITHUB_OUTPUT"
  exit 0
fi

accept_log=""
if [ -f "$in_dir/accept-output.txt" ] && [ ! -L "$in_dir/accept-output.txt" ]; then
  accept_log="$in_dir/accept-output.txt"
fi
bash "$harness_dir/format-pr-body.sh" "$ISSUE" "$base_branch" "$accept_log" > "$RUNNER_TEMP/pr-body.md"
printf 'ready=true\nbase=%s\nbase_branch=%s\n' "$base" "$base_branch" >> "$GITHUB_OUTPUT"
