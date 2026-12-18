#!/usr/bin/env bash
# tools/harness/worker/prep.sh
# Runs on origin/main before PR branch checkout: fetches task metadata, detects layer/externalGroups,
# resolves base branch & pinned node binary SHA, validates accept spec, and initializes meta.json.
set -euo pipefail

if [ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}${ACTIONS_ID_TOKEN_REQUEST_URL+x}" ]; then
  exec env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL \
    bash --noprofile --norc -euo pipefail "$0" "$@"
fi

script_dir=$(cd "$(dirname "$0")" && pwd)
harness_dir=$(cd "$script_dir/.." && pwd)

: "${ISSUE:?ISSUE is required}"
: "${ATTEMPT:?ATTEMPT is required}"
: "${MODEL_TIER:?MODEL_TIER is required}"
: "${GH_REPO:?GH_REPO is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || { echo "prep: invalid ISSUE: $ISSUE" >&2; exit 2; }
[[ "$ATTEMPT" =~ ^[1-9][0-9]?$ ]] || { echo "prep: invalid ATTEMPT: $ATTEMPT" >&2; exit 2; }
case "$MODEL_TIER" in primary|slow) ;; *) echo "prep: invalid MODEL_TIER: $MODEL_TIER" >&2; exit 2 ;; esac

mkdir -p "$RUNNER_TEMP/out"
gh api "repos/$GH_REPO/issues/$ISSUE" > "$RUNNER_TEMP/issue.json"
issue_state=$(jq -r '(.state // "") | ascii_downcase' "$RUNNER_TEMP/issue.json")
if [ "$issue_state" != "open" ]; then
  echo "prep: issue #$ISSUE is ${issue_state:-unknown} (not open); failing fast before setup" >&2
  exit 1
fi
jq -r '.body // ""' "$RUNNER_TEMP/issue.json" > "$RUNNER_TEMP/task.md"

node "$script_dir/route.mjs" "$RUNNER_TEMP/issue.json" --github-output >/dev/null

main_sha=$(git rev-parse origin/main)
[[ "$main_sha" =~ ^[0-9a-f]{40}$ ]] || { echo "prep: invalid origin/main SHA: $main_sha" >&2; exit 1; }

base_branch=$(node "$harness_dir/resolve-base-branch.mjs" "$ISSUE")
[[ "$base_branch" =~ ^(main|agent/issue-[1-9][0-9]*)$ ]] && [ "$base_branch" != "agent/issue-$ISSUE" ] || {
  echo "prep: invalid resolved base_branch: $base_branch" >&2
  exit 1
}

node_bin=$(readlink -f "$(command -v node)")
test -f "$node_bin" && test ! -L "$node_bin" || { echo "prep: unable to resolve regular node binary" >&2; exit 1; }
node_sha=$(sha256sum "$node_bin" | awk '{print $1}')

if awk '{ gsub(/\r/, ""); if ($0 ~ /^```accept[ \t]*$/) f = 1 } END { exit !f }' "$RUNNER_TEMP/task.md"; then
  node "$harness_dir/task-accept.mjs" < "$RUNNER_TEMP/task.md" > "$RUNNER_TEMP/task-accept.md"
else
  : > "$RUNNER_TEMP/task-accept.md"
fi
accept_b64=$(base64 -w0 < "$RUNNER_TEMP/task-accept.md")

printf 'base_branch=%s\nmain_sha=%s\naccept_b64=%s\nnode_bin=%s\nnode_sha=%s\n' \
  "$base_branch" "$main_sha" "$accept_b64" "$node_bin" "$node_sha" >> "$GITHUB_OUTPUT"

printf '{"issue":%s,"stage":"infra"}\n' "$ISSUE" > "$RUNNER_TEMP/out/meta.json"
