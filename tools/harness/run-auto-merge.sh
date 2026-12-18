#!/usr/bin/env bash
# tools/harness/run-auto-merge.sh PR_NUMBER HEAD_SHA [SELF_CHECK_NAME]
# Executed strictly from an immutable `ref: main` checkout by ci.yml / review.yml.
# Mints a short-lived GitHub App token via mint-app-token.sh and runs auto-merge-gate.mjs.
set -euo pipefail

PR_NUMBER=${1:?PR_NUMBER required}
HEAD_SHA=${2:?HEAD_SHA required}
SELF_CHECK=${3:-}
script_dir=$(cd "$(dirname "$0")" && pwd)

# shellcheck source=mint-app-token.sh
. "$script_dir/mint-app-token.sh" --no-git-identity
node "$script_dir/auto-merge-gate.mjs" check-and-merge "$PR_NUMBER" "$HEAD_SHA" "$SELF_CHECK"
