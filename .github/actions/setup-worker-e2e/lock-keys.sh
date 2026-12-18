#!/usr/bin/env bash
# setup-worker-e2e: resolve the demo-projects cache lock key from the immutable trusted MAIN_SHA (only when demo projects are absent).
# run-engine-assets.sh executes from the MAIN_SHA worktree with Actions runtime / output / token env scrubbed.
# env: MAIN_SHA; outputs ($GITHUB_OUTPUT): have_demo (+ run-engine-assets.sh --keys outputs when have_demo=false)
set -euo pipefail
[ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}${ACTIONS_ID_TOKEN_REQUEST_URL+x}" ] \
  || exec env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL bash --noprofile --norc -eo pipefail "$0" "$@"
if [ -d "lift/out-app/host-extra/resources/Data/Demo projects/Demo songs" ]; then echo "have_demo=true" >> "$GITHUB_OUTPUT"; exit 0; fi
MAIN_SHA=${MAIN_SHA:-}
[[ "$MAIN_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "setup-worker-e2e: invalid main-sha: $MAIN_SHA" >&2; exit 1; }
echo "have_demo=false" >> "$GITHUB_OUTPUT"
tm="$RUNNER_TEMP/trusted-main-demo-keys"
helper="$RUNNER_TEMP/trusted-setup-ref.sh"
HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 \
  git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null \
  show "$MAIN_SHA:tools/harness/setup-trusted-ref.sh" > "$helper"
trap 'bash "$helper" cleanup "$tm"; rm -f "$helper"' EXIT
bash "$helper" create "$tm" --ref "$MAIN_SHA" >/dev/null
env -u ACTIONS_RUNTIME_TOKEN -u ACTIONS_RUNTIME_URL -u ACTIONS_CACHE_URL -u ACTIONS_RESULTS_URL -u ACTIONS_CACHE_SERVICE_V2 \
  -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY -u GH_TOKEN -u GITHUB_TOKEN \
  bash "$tm/tools/harness/run-engine-assets.sh" --keys "$tm/ci/artifacts.lock" "$tm/ci/external-installers.txt" \
  "$tm/ci/plugin-builtin-prefixes.txt" "$tm/lift/plugins" >> "$GITHUB_OUTPUT"
