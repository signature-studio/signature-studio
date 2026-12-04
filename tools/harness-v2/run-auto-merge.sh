#!/usr/bin/env bash
# tools/harness-v2/run-auto-merge.sh PR_NUMBER HEAD_SHA SELF_CHECK_NAME
# Executed strictly from an immutable `ref: main` checkout by app-ci.yml, engine-build.yml, and pr-review.yml.
# Mints a short-lived GitHub App token via pinned botid and runs auto-merge-gate.mjs from `main`.
set -euo pipefail
PR_NUMBER=${1:?PR_NUMBER required}
HEAD_SHA=${2:?HEAD_SHA required}
SELF_CHECK=${3:-}

. tools/harness-v2/mint-app-token.sh
if [ "${PR_REVIEW_RERUN_FAILED:-}" = "true" ]; then
  node tools/harness-v2/dependabot-pr.mjs halt-rerun-crash "$PR_NUMBER" "$HEAD_SHA"
  exit 0
fi
node tools/harness-v2/auto-merge-gate.mjs check-and-merge "$PR_NUMBER" "$HEAD_SHA" "$SELF_CHECK"
