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

abort_prep() {
  local msg=$1 stage=${2:-infra}
  echo "$msg" >&2
  mkdir -p "$RUNNER_TEMP/out"
  if [[ "${ISSUE:-}" =~ ^[1-9][0-9]*$ ]]; then
    printf '{"issue":%s,"stage":"%s","agentOk":false,"judgeOk":false,"exportOk":false}\n' "$ISSUE" "$stage" > "$RUNNER_TEMP/out/meta.json"
  fi
  printf 'ok=false\n' >> "$GITHUB_OUTPUT"
  exit 0
}

[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || abort_prep "prep: invalid ISSUE: $ISSUE"
[[ "$ATTEMPT" =~ ^[1-9][0-9]?$ ]] || abort_prep "prep: invalid ATTEMPT: $ATTEMPT"
case "$MODEL_TIER" in primary|slow) ;; *) abort_prep "prep: invalid MODEL_TIER: $MODEL_TIER" ;; esac

mkdir -p "$RUNNER_TEMP/out"
rm -f "$RUNNER_TEMP/out/spec-error.txt"
gh api "repos/$GH_REPO/issues/$ISSUE" > "$RUNNER_TEMP/issue.json"
issue_state=$(jq -r '(.state // "") | ascii_downcase' "$RUNNER_TEMP/issue.json")
if [ "$issue_state" != "open" ]; then
  abort_prep "prep: issue #$ISSUE is ${issue_state:-unknown} (not open); failing fast before setup"
fi

mq_json=$(node "$script_dir/mq-guard.mjs" "$GH_REPO" "$ISSUE" || printf '{"queued":false}')
if jq -e '.queued == true and (.pr | type) == "number" and .pr > 0' <<<"$mq_json" >/dev/null 2>&1; then
  mq_pr=$(jq -r '.pr | tostring' <<<"$mq_json")
  mq_state=$(jq -r '.mqState // "UNKNOWN"' <<<"$mq_json")
  mq_pos=$(jq -r 'if .position == null then "?" else (.position | tostring) end' <<<"$mq_json")
  abort_prep "prep: PR #${mq_pr} on agent/issue-${ISSUE} is already queued in Merge Queue (state=${mq_state}, position=${mq_pos}); failing fast before setup"
fi
jq -r '.body // ""' "$RUNNER_TEMP/issue.json" > "$RUNNER_TEMP/task.md"

node "$script_dir/route.mjs" "$RUNNER_TEMP/issue.json" --github-output >/dev/null || \
  abort_prep "prep: worker route resolution failed"

main_sha=$(git rev-parse origin/main)
[[ "$main_sha" =~ ^[0-9a-f]{40}$ ]] || abort_prep "prep: invalid origin/main SHA: $main_sha"

base_branch=$(node "$harness_dir/resolve-base-branch.mjs" "$ISSUE") || \
  abort_prep "prep: resolve-base-branch failed"
[[ "$base_branch" =~ ^(main|agent/issue-[1-9][0-9]*)$ ]] && [ "$base_branch" != "agent/issue-$ISSUE" ] || \
  abort_prep "prep: invalid resolved base_branch: $base_branch"

node_bin=$(readlink -f "$(command -v node)")
test -f "$node_bin" && test ! -L "$node_bin" || abort_prep "prep: unable to resolve regular node binary"
node_sha=$(sha256sum "$node_bin" | awk '{print $1}')

if awk '{ gsub(/\r/, ""); if ($0 ~ /^```accept[ \t]*$/) f = 1 } END { exit !f }' "$RUNNER_TEMP/task.md"; then
  if ! node "$harness_dir/task-accept.mjs" < "$RUNNER_TEMP/task.md" > "$RUNNER_TEMP/task-accept.md" 2> "$RUNNER_TEMP/out/spec-error.txt"; then
    [ ! -s "$RUNNER_TEMP/out/spec-error.txt" ] || cat "$RUNNER_TEMP/out/spec-error.txt" >&2 || true
    if [ ! -s "$RUNNER_TEMP/out/spec-error.txt" ]; then
      printf 'prep: task accept specification rejected by allowlist\n' > "$RUNNER_TEMP/out/spec-error.txt"
    fi
    abort_prep "prep: task accept specification rejected by allowlist" "spec"
  fi
  rm -f "$RUNNER_TEMP/out/spec-error.txt"
else
  : > "$RUNNER_TEMP/task-accept.md"
fi
accept_b64=$(base64 -w0 < "$RUNNER_TEMP/task-accept.md")

printf 'ok=true\nbase_branch=%s\nmain_sha=%s\naccept_b64=%s\nnode_bin=%s\nnode_sha=%s\n' \
  "$base_branch" "$main_sha" "$accept_b64" "$node_bin" "$node_sha" >> "$GITHUB_OUTPUT"

printf '{"issue":%s,"stage":"infra","agentOk":false,"judgeOk":false,"exportOk":false}\n' "$ISSUE" > "$RUNNER_TEMP/out/meta.json"
