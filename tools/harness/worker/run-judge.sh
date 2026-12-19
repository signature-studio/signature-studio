#!/usr/bin/env bash
# tools/harness/worker/run-judge.sh
# Executed strictly from the detached immutable $MAIN_SHA worktree after .git hardening.
# Verifies pinned node SHA-256, re-fetches verified issue spec, scrubs tokens, and execs run-worker-judge.sh.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
harness_dir=$(cd "$script_dir/.." && pwd)
trusted_main="${TRUSTED_MAIN:-$(cd "$harness_dir/../.." && pwd)}"

cleanup_on_abort() {
  rm -rf "${RUNNER_TEMP:-/nonexistent}/trusted-node-bin"
  case "${trusted_main:-}" in "${RUNNER_TEMP:-/nonexistent}/trusted-main"*)
    git -c core.hooksPath=/dev/null -c core.fsmonitor=false worktree remove --force "$trusted_main" 2>/dev/null || rm -rf "$trusted_main"
    git -c core.hooksPath=/dev/null -c core.fsmonitor=false worktree prune 2>/dev/null || true ;;
  esac
}
trap cleanup_on_abort EXIT

: "${ISSUE:?ISSUE is required}"
: "${BASE_SHA:?BASE_SHA is required}"
: "${NODE_BIN:?NODE_BIN is required}"
: "${NODE_SHA:?NODE_SHA is required}"
: "${GH_REPO:?GH_REPO is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

fail_run_judge() {
  echo "$1" >&2
  mkdir -p "$RUNNER_TEMP/out"
  if [[ "${ISSUE:-}" =~ ^[1-9][0-9]*$ ]]; then
    printf '{"issue":%s,"stage":"judge","judgeOk":false}\n' "$ISSUE" > "$RUNNER_TEMP/out/meta.json"
  fi
  [ -n "${GITHUB_OUTPUT:-}" ] && printf 'ok=false\n' >> "$GITHUB_OUTPUT" || true
  exit 0
}

[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || fail_run_judge "run-judge: invalid ISSUE: $ISSUE"
[[ "$BASE_SHA" =~ ^[0-9a-f]{40}$ ]] || fail_run_judge "run-judge: invalid BASE_SHA: $BASE_SHA"
[[ "$NODE_SHA" =~ ^[0-9a-f]{64}$ ]] || fail_run_judge "run-judge: invalid NODE_SHA"

orig_path="${ACCEPT_PATH:-$PATH}"
accept_path=$(awk -v h="$HOME/.opencode/bin" \
  'BEGIN{RS=":";ORS=":"} { gsub(/\r|\n/, ""); if ($0!=h && $0!=(h "/") && $0!="") print }' <<<"$orig_path")
accept_path=${accept_path%:}

rm -rf \
  "$HOME/.opencode/bin" \
  "$RUNNER_TEMP/issue-spec-verified.md" \
  "$RUNNER_TEMP/task-accept-verified.md" \
  "$RUNNER_TEMP/trusted-node-bin" \
  "$RUNNER_TEMP/out/judge.txt" \
  "$RUNNER_TEMP/out/diff-review.md" \
  "$RUNNER_TEMP/out/accept-output.txt"

test -f "$NODE_BIN" && test ! -L "$NODE_BIN" && [ "$(sha256sum "$NODE_BIN" | awk '{print $1}')" = "$NODE_SHA" ] || \
  fail_run_judge "run-judge: pinned node binary verification failed"
mkdir -p "$RUNNER_TEMP/trusted-node-bin"
ln -s "$NODE_BIN" "$RUNNER_TEMP/trusted-node-bin/node"

gh api "repos/$GH_REPO/issues/$ISSUE" --jq '"\(.title // "")\n\n\(.body // "")"' > "$RUNNER_TEMP/issue-spec-verified.md"
if [ -n "${ACCEPT_B64:-}" ]; then
  printf '%s' "$ACCEPT_B64" | base64 -d > "$RUNNER_TEMP/task-accept-verified.md"
else
  : > "$RUNNER_TEMP/task-accept-verified.md"
fi

trusted_gh_output="${GITHUB_OUTPUT:-}"
trap - EXIT
exec env \
  -u ACTIONS_RUNTIME_TOKEN -u ACTIONS_RUNTIME_URL -u ACTIONS_CACHE_URL -u ACTIONS_RESULTS_URL \
  -u ACTIONS_CACHE_SERVICE_V2 -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_OUTPUT -u GH_TOKEN -u GITHUB_TOKEN \
  -u NODE_OPTIONS \
  NODE_OPTIONS="--max-old-space-size=12288" \
  TRUSTED_GITHUB_OUTPUT="$trusted_gh_output" \
  TRUSTED_SYS_PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  PATH="$RUNNER_TEMP/trusted-node-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  ACCEPT_PATH="$accept_path" \
  bash "$harness_dir/run-worker-judge.sh" \
    "$BASE_SHA" \
    "$RUNNER_TEMP/issue-spec-verified.md" \
    "$RUNNER_TEMP/task-accept-verified.md" \
    "$RUNNER_TEMP/out" \
    "agent/issue-$ISSUE"
