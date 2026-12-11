#!/usr/bin/env bash
# tools/harness-v2/mint-app-token.sh : Source this script to mint a step-local GitHub App token via direct Node.js (node:crypto + fetch).
# Requires APP_CLIENT_ID, APP_PRIVATE_KEY, APP_INSTALLATION_ID in env; exports GIT_CONFIG_GLOBAL & GH_CONFIG_DIR.
_mint_app_token_cleanup() {
  if [ -n "${_MINT_APP_TOKEN_DIR:-}" ]; then
    rm -rf "$_MINT_APP_TOKEN_DIR"
  fi
}

_mint_app_token_main() {
  local script_dir tmp_root
  : "${APP_CLIENT_ID:?APP_CLIENT_ID is required}"
  : "${APP_PRIVATE_KEY:?APP_PRIVATE_KEY is required}"
  : "${APP_INSTALLATION_ID:?APP_INSTALLATION_ID is required}"
  script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  tmp_root="${RUNNER_TEMP:-/tmp}"
  mkdir -p "$tmp_root"
  [ -z "${_MINT_APP_TOKEN_DIR:-}" ] || rm -rf "$_MINT_APP_TOKEN_DIR"
  _MINT_APP_TOKEN_DIR=$(mktemp -d "$tmp_root/app-token.XXXXXX")
  chmod 700 "$_MINT_APP_TOKEN_DIR"
  trap _mint_app_token_cleanup EXIT
  if ! node "$script_dir/mint-app-token.mjs" "$_MINT_APP_TOKEN_DIR"; then
    rm -rf "$_MINT_APP_TOKEN_DIR"
    _MINT_APP_TOKEN_DIR=""
    return 1
  fi
  export GH_CONFIG_DIR="$_MINT_APP_TOKEN_DIR/gh" GIT_CONFIG_GLOBAL="$_MINT_APP_TOKEN_DIR/git/config"
}

_mint_app_token_main
