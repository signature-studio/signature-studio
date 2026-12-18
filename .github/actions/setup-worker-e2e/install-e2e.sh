#!/usr/bin/env bash
# setup-worker-e2e: scrubbed tools/e2e install, Playwright Chromium install on cache miss, and Demo projects staging.
# Re-execs itself with Actions runtime / OIDC / output-file / token env removed before running any package scripts.
# env: PW_CACHE_HIT
set -euo pipefail
[ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}${ACTIONS_ID_TOKEN_REQUEST_URL+x}${ACTIONS_RUNTIME_TOKEN+x}${ACTIONS_RUNTIME_URL+x}${ACTIONS_CACHE_URL+x}\
${ACTIONS_RESULTS_URL+x}${ACTIONS_CACHE_SERVICE_V2+x}${GITHUB_ENV+x}${GITHUB_PATH+x}${GITHUB_OUTPUT+x}${GITHUB_STEP_SUMMARY+x}${GH_TOKEN+x}${GITHUB_TOKEN+x}" ] \
  || exec env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL -u ACTIONS_RUNTIME_TOKEN -u ACTIONS_RUNTIME_URL \
    -u ACTIONS_CACHE_URL -u ACTIONS_RESULTS_URL -u ACTIONS_CACHE_SERVICE_V2 -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_OUTPUT \
    -u GITHUB_STEP_SUMMARY -u GH_TOKEN -u GITHUB_TOKEN bash --noprofile --norc -eo pipefail "$0" "$@"
npm ci --prefix tools/e2e
if [ "${PW_CACHE_HIT:-}" != "true" ] || [ ! -d "$HOME/.cache/ms-playwright" ] || ! compgen -G "$HOME/.cache/ms-playwright/*" >/dev/null; then
  npx --prefix tools/e2e playwright install chromium
fi
if [ -d "lift/out-app/host-extra/resources/Data/Demo projects" ]; then
  mkdir -p lift/out-app/host/resources/Data
  cp -a "lift/out-app/host-extra/resources/Data/Demo projects" lift/out-app/host/resources/Data/
else
  echo "::warning::setup-worker-e2e: demo projects cache miss; lift/out-app/host/resources/Data/Demo projects not staged"
fi
