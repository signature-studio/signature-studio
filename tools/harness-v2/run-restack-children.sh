#!/usr/bin/env bash
# tools/harness-v2/run-restack-children.sh
# Executed strictly from an immutable `ref: main` checkout by app-ci.yml on push: main.
# Mints a short-lived oc-worker GitHub App token and restacks ONLY true stacked child agent/issue-* PRs.
set -euo pipefail

before=$(jq -r '.before // ""' "${GITHUB_EVENT_PATH:?GITHUB_EVENT_PATH required}")
after=${GITHUB_SHA:?GITHUB_SHA required}
. tools/harness-v2/mint-app-token.sh --no-git-identity
node tools/harness-v2/restack-open-prs.mjs "$before" "$after"
