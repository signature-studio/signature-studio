#!/usr/bin/env bash
# tools/harness-v2/run-auto-merge.sh PR_NUMBER HEAD_SHA SELF_CHECK_NAME
# Executed strictly from an immutable `ref: main` checkout by app-ci.yml, engine-build.yml, and pr-review.yml.
# Mints a short-lived GitHub App token via direct Node.js (mint-app-token.sh) and runs auto-merge-gate.mjs from `main`.
# Propagates exit 1 on exhausted transient `lookup`/`mergeable` settle waits (triggering oc-bridge's cooldown-gated
# auto-merge:recheck) while exiting 0 on normal `checks`/`review` waits; keeps EXIT trap cleanup intact (no exec).
set -euo pipefail
PR_NUMBER=${1:?PR_NUMBER required}
HEAD_SHA=${2:?HEAD_SHA required}
SELF_CHECK=${3:-}

. tools/harness-v2/mint-app-token.sh --no-git-identity
node tools/harness-v2/auto-merge-gate.mjs check-and-merge "$PR_NUMBER" "$HEAD_SHA" "$SELF_CHECK"
