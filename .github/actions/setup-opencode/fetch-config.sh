#!/usr/bin/env bash
# setup-opencode: fetch OPENCODE_CONFIG_CONTENT from Bitwarden Secrets Manager with a SHA-256 pinned bws binary (L-132),
# scrubbing OPENCODE_API_KEY / OIDC request env first, and export it via $GITHUB_ENV (masked, random heredoc delimiter).
# env: BWS_ACCESS_TOKEN, BWS_SECRET_ID, GITHUB_ENV, RUNNER_TEMP
set -euo pipefail
[ -z "${OPENCODE_API_KEY+x}${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}${ACTIONS_ID_TOKEN_REQUEST_URL+x}" ] \
  || exec env -u OPENCODE_API_KEY -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL bash --noprofile --norc -eo pipefail "$0" "$@"
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
[ -n "${BWS_ACCESS_TOKEN:-}" ] || { echo "setup-opencode: missing bws-access-token (BWS_ACCESS_TOKEN)" >&2; exit 1; }
[[ "${BWS_SECRET_ID:-}" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] || { echo "setup-opencode: invalid bws-secret-id UUID" >&2; exit 1; }
[ -n "${GITHUB_ENV:-}" ] || { echo "setup-opencode: missing GITHUB_ENV" >&2; exit 1; }
[ -n "${RUNNER_TEMP:-}" ] && [ -d "$RUNNER_TEMP" ] || { echo "setup-opencode: missing RUNNER_TEMP" >&2; exit 1; }
bws_ver='2.1.0'; bws_sha256='ba8233c3a4aee5d43e3c73bbd04d99e9bc5aba13bbbfd06d89b073abe732b860'
bws_dir=$(mktemp -d "${RUNNER_TEMP}/bws.XXXXXX"); chmod 700 "$bws_dir"; trap 'rm -rf "$bws_dir"' EXIT
curl -fsSL --retry 4 --retry-delay 2 --retry-all-errors --connect-timeout 15 --max-time 60 -o "$bws_dir/bws.zip" \
  "https://github.com/bitwarden/sdk-sm/releases/download/bws-v${bws_ver}/bws-x86_64-unknown-linux-gnu-${bws_ver}.zip"
printf '%s  %s\n' "$bws_sha256" "$bws_dir/bws.zip" | sha256sum -c - >/dev/null
unzip -q -o "$bws_dir/bws.zip" bws -d "$bws_dir"; chmod 700 "$bws_dir/bws"; mkdir -p "$bws_dir/home"
delays=(2 4 8 15 25 35 45 60 60); cfg=""; bws_resp=""
sleep "$((RANDOM % 4)).$((RANDOM % 10))"
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  : > "$bws_dir/bws.err"; bws_rc=0
  bws_resp=$(HOME="$bws_dir/home" "$bws_dir/bws" secret get "$BWS_SECRET_ID" --output json 2>"$bws_dir/bws.err") || bws_rc=$?
  if [ "$bws_rc" -eq 0 ] && cfg=$(jq -er '.value | select(type == "string" and length > 0)' <<<"$bws_resp" 2>/dev/null && printf x); then cfg=${cfg%$'\n'x}; break; fi
  err_msg=$(tr '\r\n' '  ' < "$bws_dir/bws.err" | sed -E 's/\x1b\[[0-9;]*[A-Za-z]//g; s/Bearer[[:space:]]+[^[:space:]]+/Bearer [REDACTED]/gi; s/[[:space:]]+/ /g')
  err_msg=${err_msg//"$BWS_ACCESS_TOKEN"/[REDACTED]}; err_msg=${err_msg:0:200}
  if [ "$attempt" -lt 10 ]; then
    wait_s=$((delays[attempt - 1] + (RANDOM % 6)))
    echo "setup-opencode: bws attempt ${attempt}/10 failed (rc=${bws_rc}): ${err_msg:-empty/invalid secret response}; retrying in ${wait_s}s" >&2
    sleep "$wait_s"
  else
    echo "setup-opencode: bws failed after 10 attempts (rc=${bws_rc}): ${err_msg:-empty/invalid secret response}" >&2; exit 1
  fi
done
[ -n "$cfg" ] || { echo "setup-opencode: empty OPENCODE_CONFIG_CONTENT" >&2; exit 1; }
mask_val=${cfg//%/%25}
mask_val=${mask_val//$'\r'/%0D}
mask_val=${mask_val//$'\n'/%0A}
echo "::add-mask::$mask_val"
delim="OPENCODE_CFG_$(openssl rand -hex 16)"
case "$cfg" in *"$delim"*) echo "setup-opencode: config delimiter collision" >&2; exit 1 ;; esac
printf 'OPENCODE_CONFIG_CONTENT<<%s\n%s\n%s\n' "$delim" "$cfg" "$delim" >> "$GITHUB_ENV"
unset BWS_ACCESS_TOKEN cfg bws_resp mask_val
