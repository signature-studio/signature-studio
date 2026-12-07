#!/usr/bin/env bash
# tools/harness-v2/mint-app-token.sh : Source this script to mint a step-local GitHub App token via pinned botid.
# Requires APP_CLIENT_ID, APP_PRIVATE_KEY, APP_INSTALLATION_ID in env; exports GIT_CONFIG_GLOBAL & GH_CONFIG_DIR.
_mint_app_token_cleanup() {
  rm -f ~/.config/botid/config.json "${GH_CONFIG_DIR:-/nonexistent}/hosts.yml"
}

_mint_app_token_main() {
  local v="0.2.3" f b e attempt git_cfg gh_cfg
  : "${APP_CLIENT_ID:?APP_CLIENT_ID is required}"
  : "${APP_PRIVATE_KEY:?APP_PRIVATE_KEY is required}"
  : "${APP_INSTALLATION_ID:?APP_INSTALLATION_ID is required}"
  f="botid_${v}_linux_amd64.tar.gz"
  b="$RUNNER_TEMP/botid-bin"
  if [ ! -x "$b/botid" ]; then
    curl -fsSL --retry 4 --retry-delay 2 --retry-all-errors --connect-timeout 15 --max-time 60 -o "$RUNNER_TEMP/$f" "https://github.com/pycabbage/botid/releases/download/v$v/$f"
    echo "fffa02853f88cf20637970f219f682c7a7768427169d4dc883491995d019fc50  $RUNNER_TEMP/$f" | sha256sum -c -
    mkdir -p "$b"
    tar -xzf "$RUNNER_TEMP/$f" -C "$b" botid
  fi
  mkdir -p ~/.config/botid
  trap _mint_app_token_cleanup EXIT
  (
    umask 077
    jq -n --arg c "$APP_CLIENT_ID" --arg k "$APP_PRIVATE_KEY" --argjson i "$APP_INSTALLATION_ID" \
      '{default: "worker", identities: {worker: {clientId: $c, privateKey: $k, installationId: $i}}}' \
      > ~/.config/botid/config.json
  )
  git_cfg=""
  gh_cfg=""
  for attempt in 1 2 3; do
    if "$b/botid" issue 2>/dev/null \
      && e=$("$b/botid" env --format json --cwd "${GITHUB_WORKSPACE:-$PWD}") \
      && git_cfg=$(printf '%s' "$e" | jq -er .GIT_CONFIG_GLOBAL) \
      && gh_cfg=$(printf '%s' "$e" | jq -er .GH_CONFIG_DIR); then
      break
    fi
    git_cfg=""
    gh_cfg=""
    if [ "$attempt" -lt 3 ]; then
      sleep $((attempt * 2))
    else
      rm -f ~/.config/botid/config.json
      echo "mint-app-token: botid failed after 3 attempts" >&2
      return 1
    fi
  done
  rm -f ~/.config/botid/config.json
  export GIT_CONFIG_GLOBAL="$git_cfg" GH_CONFIG_DIR="$gh_cfg"
}

_mint_app_token_main
