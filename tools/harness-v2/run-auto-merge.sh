#!/usr/bin/env bash
# tools/harness-v2/run-auto-merge.sh PR_NUMBER HEAD_SHA SELF_CHECK_NAME
# Executed strictly from an immutable `ref: main` checkout by app-ci.yml, engine-build.yml, and pr-review.yml.
# Mints a short-lived GitHub App token via pinned botid and runs auto-merge-gate.mjs from `main`.
set -euo pipefail
PR_NUMBER=${1:?PR_NUMBER required}
HEAD_SHA=${2:?HEAD_SHA required}
SELF_CHECK=${3:-}

v=0.2.3
f="botid_${v}_linux_amd64.tar.gz"
b="$RUNNER_TEMP/botid-bin"
curl -fsSL -o "$RUNNER_TEMP/$f" "https://github.com/pycabbage/botid/releases/download/v$v/$f"
echo "fffa02853f88cf20637970f219f682c7a7768427169d4dc883491995d019fc50  $RUNNER_TEMP/$f" | sha256sum -c -
mkdir -p "$b" ~/.config/botid
tar -xzf "$RUNNER_TEMP/$f" -C "$b" botid
cleanup() { rm -f ~/.config/botid/config.json "${GH_CONFIG_DIR:-/nonexistent}/hosts.yml"; }
trap cleanup EXIT
umask 077
jq -n --arg c "$APP_CLIENT_ID" --arg k "$APP_PRIVATE_KEY" --argjson i "$APP_INSTALLATION_ID" \
  '{default: "worker", identities: {worker: {clientId: $c, privateKey: $k, installationId: $i}}}' \
  > ~/.config/botid/config.json
"$b/botid" issue 2>/dev/null
e=$("$b/botid" env --format json --cwd "$GITHUB_WORKSPACE")
export GIT_CONFIG_GLOBAL=$(printf '%s' "$e" | jq -r .GIT_CONFIG_GLOBAL)
export GH_CONFIG_DIR=$(printf '%s' "$e" | jq -r .GH_CONFIG_DIR)
node tools/harness-v2/auto-merge-gate.mjs check-and-merge "$PR_NUMBER" "$HEAD_SHA" "$SELF_CHECK"
