#!/usr/bin/env bash
# setup-opencode: exchange the GitHub Actions OIDC token for an OpenCode Console API key (L-112) and export OPENCODE_API_KEY
# via $GITHUB_ENV (masked). env: AUDIENCE, OPENCODE_OIDC_CLIENT_ID, ACTIONS_ID_TOKEN_REQUEST_TOKEN, ACTIONS_ID_TOKEN_REQUEST_URL
set -euo pipefail
[ -n "${OPENCODE_OIDC_CLIENT_ID:-}" ] || { echo "setup-opencode: missing client-id (OPENCODE_OIDC_CLIENT_ID)" >&2; exit 1; }
[ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ] && [ -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || { echo "setup-opencode: missing GitHub OIDC request environment (id-token: write required)" >&2; exit 1; }
case "$ACTIONS_ID_TOKEN_REQUEST_URL" in https://*) ;; *) echo "setup-opencode: ACTIONS_ID_TOKEN_REQUEST_URL must use https://" >&2; exit 1 ;; esac
[ -n "${GITHUB_ENV:-}" ] || { echo "setup-opencode: missing GITHUB_ENV" >&2; exit 1; }
oidc_resp=$(
  jq -rn '"oauth2-bearer = " + (env.ACTIONS_ID_TOKEN_REQUEST_TOKEN | tojson)' \
    | curl --fail --silent --show-error --retry 4 --retry-delay 2 --retry-all-errors --connect-timeout 15 --max-time 60 \
      --config - \
      --get --data-urlencode "audience=$AUDIENCE" \
      "$ACTIONS_ID_TOKEN_REQUEST_URL"
)
oidc=$(jq -er '.value | select(type == "string" and length > 0 and . != "null" and (test("[\r\n]") | not))' <<<"$oidc_resp")
echo "::add-mask::$oidc"
unset oidc_resp
token_resp=$(
  OIDC_SUBJECT_TOKEN="$oidc" jq -rn \
    '"data-urlencode = " + ("client_id=" + env.OPENCODE_OIDC_CLIENT_ID | tojson), "data-urlencode = " + ("subject_token=" + env.OIDC_SUBJECT_TOKEN | tojson)' \
    | curl --fail --silent --show-error --retry 4 --retry-delay 2 --retry-all-errors --connect-timeout 15 --max-time 60 \
      --config - \
      https://opencode.ai/console/auth/oauth/token \
      --data-urlencode grant_type=urn:ietf:params:oauth:grant-type:token-exchange \
      --data-urlencode subject_token_type=urn:ietf:params:oauth:token-type:jwt
)
token=$(jq -er '.access_token | select(type == "string" and length > 0 and . != "null" and (test("[\r\n]") | not))' <<<"$token_resp")
echo "::add-mask::$token"
unset token_resp oidc
printf 'OPENCODE_API_KEY=%s\n' "$token" >> "$GITHUB_ENV"
