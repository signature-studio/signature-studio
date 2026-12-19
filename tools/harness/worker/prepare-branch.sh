#!/usr/bin/env bash
# tools/harness/worker/prepare-branch.sh
# Executed from an immutable $MAIN_SHA worktree to prepare agent/issue-<N>, build .handoff.md,
# and place plugin DLLs for engine tasks.
set -euo pipefail

if [ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}${ACTIONS_ID_TOKEN_REQUEST_URL+x}" ]; then
  exec env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL \
    bash --noprofile --norc -euo pipefail "$0" "$@"
fi

script_dir=$(cd "$(dirname "$0")" && pwd)
harness_dir=$(cd "$script_dir/.." && pwd)
root_dir=$(cd "$harness_dir/../.." && pwd)

: "${ISSUE:?ISSUE is required}"
: "${BASE_BRANCH:?BASE_BRANCH is required}"
: "${ROUTED_TIER:?ROUTED_TIER is required}"
: "${FAILED_ATTEMPTS:?FAILED_ATTEMPTS is required}"
: "${LAYER:?LAYER is required}"

out_snap=$(mktemp "${RUNNER_TEMP:-/tmp}/prep-branch-out.XXXXXX")
trap 'rm -f "$out_snap"' EXIT
GITHUB_OUTPUT="$out_snap" bash "$harness_dir/prepare-worker-branch.sh" "$ISSUE" "$BASE_BRANCH" "$ROUTED_TIER" "$FAILED_ATTEMPTS"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  cat "$out_snap" >> "$GITHUB_OUTPUT"
fi
prep_ok=$(awk -F= '$1 == "ok" { v = $2 } END { print v }' "$out_snap")
[ "$prep_ok" = "true" ] || exit 0

if [ "$LAYER" = "engine" ] && [ -d lift/plugins ] && [ -d lift/out-app/host-extra/plugins ]; then
  node "$root_dir/tools/place-plugin-dlls.mjs" --root "$PWD" || \
    echo "::warning::place-plugin-dlls exited non-zero on merged PR branch; continuing"
fi
