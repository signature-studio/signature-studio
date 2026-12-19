#!/usr/bin/env bash
# tools/harness/mint-app-token.sh
# Source this script to mint a step-local GitHub App token via Node.js (node:crypto + fetch).
# Requires APP_CLIENT_ID, APP_PRIVATE_KEY, APP_INSTALLATION_ID in env; exports GH_CONFIG_DIR and GIT_CONFIG_GLOBAL.
_mint_app_token_cleanup() {
  if [ -n "${_MINT_APP_TOKEN_DIR:-}" ]; then
    rm -rf "$_MINT_APP_TOKEN_DIR"
  fi
}

_mint_app_token_main() {
  local script_dir tmp_root no_git_identity=""
  if [ "$#" -eq 1 ] && [ "${1:-}" = "--no-git-identity" ]; then
    no_git_identity=1
  fi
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
  local mint_args=("$_MINT_APP_TOKEN_DIR")
  [ -z "$no_git_identity" ] || mint_args+=(--no-git-identity)
  # Propagate node's natural exit status without an explicit `return "$rc"` (including when sourced inside
  # `&&` / `||` contexts where bash disables `set -e`); the EXIT trap removes `_MINT_APP_TOKEN_DIR`.
  node "$script_dir/mint-app-token.mjs" "${mint_args[@]}" && {
    export GH_CONFIG_DIR="$_MINT_APP_TOKEN_DIR/gh"
    if [ -n "$no_git_identity" ]; then
      unset GIT_CONFIG_GLOBAL
    else
      export GIT_CONFIG_GLOBAL="$_MINT_APP_TOKEN_DIR/git/config"
    fi
  }
}

_mint_app_token_main "$@"
