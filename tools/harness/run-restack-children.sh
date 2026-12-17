#!/usr/bin/env bash
# tools/harness/run-restack-children.sh
# Executed from an immutable `ref: main` checkout by ci.yml on push: main.
# Mints a short-lived oc-worker GitHub App token and restacks stacked child agent/issue-* PRs.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
before=$(jq -r '.before // ""' "${GITHUB_EVENT_PATH:?GITHUB_EVENT_PATH required}")
after=${GITHUB_SHA:?GITHUB_SHA required}

# shellcheck source=mint-app-token.sh
. "$script_dir/mint-app-token.sh" --no-git-identity
node "$script_dir/restack-open-prs.mjs" "$before" "$after"
