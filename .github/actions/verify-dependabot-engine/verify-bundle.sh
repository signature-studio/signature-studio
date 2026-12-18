#!/usr/bin/env bash
# verify-dependabot-engine: install app deps and verify the untrusted Dependabot bundle/app dist with every Actions runtime,
# OIDC, GitHub token, R2/AWS and Cloudflare credential removed from the environment.
set -euo pipefail
scrub=(env -u ACTIONS_RUNTIME_TOKEN -u ACTIONS_RUNTIME_URL -u ACTIONS_CACHE_URL -u ACTIONS_RESULTS_URL -u ACTIONS_CACHE_SERVICE_V2
  -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL -u GH_TOKEN -u GITHUB_TOKEN
  -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN -u AWS_REGION -u AWS_DEFAULT_REGION -u AWS_ENDPOINT_URL
  -u RUNS_ON_S3_BUCKET_CACHE -u RUNS_ON_S3_BUCKET_ENDPOINT -u RUNS_ON_S3_FORCE_PATH_STYLE
  -u R2_CACHE_ASSETS_ACCESS_KEY_ID -u R2_CACHE_ASSETS_SECRET_ACCESS_KEY -u R2_ARTIFACT_ACCESS_KEY_ID -u R2_ARTIFACT_SECRET_ACCESS_KEY
  -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID)
"${scrub[@]}" npm ci --prefix app
"${scrub[@]}" bash tools/harness/run-dependabot-bundle-verify.sh
