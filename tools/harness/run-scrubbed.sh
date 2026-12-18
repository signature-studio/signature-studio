#!/usr/bin/env bash
# tools/harness/run-scrubbed.sh CMD [ARGS...]
# Executes CMD with every Actions runtime/cache/OIDC credential and GitHub token removed from the
# environment, so untrusted build steps (Dependabot PR heads, npm scripts) can never read them.
set -euo pipefail
[ "$#" -gt 0 ] || { echo "usage: run-scrubbed.sh CMD [ARGS...]" >&2; exit 2; }
exec env \
  -u ACTIONS_RUNTIME_TOKEN -u ACTIONS_RUNTIME_URL -u ACTIONS_CACHE_URL -u ACTIONS_RESULTS_URL \
  -u ACTIONS_CACHE_SERVICE_V2 -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL \
  -u GH_TOKEN -u GITHUB_TOKEN \
  "$@"
