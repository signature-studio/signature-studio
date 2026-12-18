#!/usr/bin/env bash
# tools/harness/worker/run-doc-lint.sh
# Runs conditional advisory Japanese textlint with zero tokens and --ignore-scripts.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
harness_dir=$(cd "$script_dir/.." && pwd)

: "${ISSUE:?ISSUE is required}"
: "${BASE_BRANCH:?BASE_BRANCH is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || { echo "run-doc-lint: invalid ISSUE: $ISSUE" >&2; exit 2; }
[[ "$BASE_BRANCH" =~ ^(main|agent/issue-[1-9][0-9]*)$ ]] || { echo "run-doc-lint: invalid BASE_BRANCH: $BASE_BRANCH" >&2; exit 2; }

tl_dir="$RUNNER_TEMP/textlint"
mkdir -p "$tl_dir"
read -r -a pkgs <<< "$(node "$harness_dir/doc-lint.mjs" --packages)"
if [ "${#pkgs[@]}" -gt 0 ] && npm --prefix "$tl_dir" install --ignore-scripts --no-save --no-audit --no-fund "${pkgs[@]}" >/dev/null 2>&1; then
  tl_out=$(node "$harness_dir/doc-lint.mjs" \
    --changed-against "origin/$BASE_BRANCH" \
    --head "origin/agent/issue-$ISSUE" \
    --bin "$tl_dir/node_modules/.bin/textlint" \
    --advisory 2>&1 || true)
  if [ -n "$tl_out" ]; then
    printf '\n### Advisory Japanese Doc Lint (textlint)\n```text\n%s\n```\n' "$(printf '%s\n' "$tl_out" | head -n 60)" >> "$RUNNER_TEMP/review.md"
  fi
fi
