#!/usr/bin/env bash
# setup-opencode: helper functions sourced by action.yml to fetch a GitHub OIDC JWT and exchange it for
# an OpenCode Console API key (L-112). Log masking stays strictly in setup-opencode/action.yml (L-031).

fetch_oidc_jwt() {
  [ -n "${OPENCODE_OIDC_CLIENT_ID:-}" ] || { echo "setup-opencode: missing client-id (OPENCODE_OIDC_CLIENT_ID)" >&2; return 1; }
  [ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ] && [ -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || { echo "setup-opencode: missing GitHub OIDC request environment (id-token: write required)" >&2; return 1; }
  case "$ACTIONS_ID_TOKEN_REQUEST_URL" in https://*) ;; *) echo "setup-opencode: ACTIONS_ID_TOKEN_REQUEST_URL must use https://" >&2; return 1 ;; esac
  [ -n "${GITHUB_ENV:-}" ] || { echo "setup-opencode: missing GITHUB_ENV" >&2; return 1; }
  local oidc_resp
  oidc_resp=$(
    jq -rn '"oauth2-bearer = " + (env.ACTIONS_ID_TOKEN_REQUEST_TOKEN | tojson)' \
      | curl --fail --silent --show-error --retry 4 --retry-delay 2 --retry-all-errors --connect-timeout 15 --max-time 60 \
        --config - \
        --get --data-urlencode "audience=$AUDIENCE" \
        "$ACTIONS_ID_TOKEN_REQUEST_URL"
  )
  jq -er '.value | select(type == "string" and length > 0 and . != "null" and (test("[\r\n]") | not))' <<<"$oidc_resp"
}

exchange_oidc_token() {
  local subject_token=${1:?subject_token required} token_resp
  token_resp=$(
    OIDC_SUBJECT_TOKEN="$subject_token" jq -rn \
      '"data-urlencode = " + ("client_id=" + env.OPENCODE_OIDC_CLIENT_ID | tojson), "data-urlencode = " + ("subject_token=" + env.OIDC_SUBJECT_TOKEN | tojson)' \
      | curl --fail --silent --show-error --retry 4 --retry-delay 2 --retry-all-errors --connect-timeout 15 --max-time 60 \
        --config - \
        https://opencode.ai/console/auth/oauth/token \
        --data-urlencode grant_type=urn:ietf:params:oauth:grant-type:token-exchange \
        --data-urlencode subject_token_type=urn:ietf:params:oauth:token-type:jwt
  )
  jq -er '.access_token | select(type == "string" and length > 0 and . != "null" and (test("[\r\n]") | not))' <<<"$token_resp"
}
