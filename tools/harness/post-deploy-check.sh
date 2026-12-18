#!/usr/bin/env bash
# tools/harness/post-deploy-check.sh [--url URL] [--manifest-path PATH] [--expected-version VER] [--no-access-auth] [--allow-skip-unconfigured]
# Post-deploy live production verification (LIVE-01):
# Verifies HTTP 200, cross-origin isolation & security headers (COOP/COEP/CORP, CSP, nosniff, X-Robots-Tag),
# and live manifest JSON integrity. Fail-closed by default when PROD_URL or CF_ACCESS_* secrets are unset;
# pass --allow-skip-unconfigured explicitly to warn and exit 0 when live verification credentials are absent.
set -euo pipefail

prod_url="${PROD_URL:-}"
manifest_path="${MANIFEST_PATH:-/assets/manifest.json}"
expected_version="${EXPECTED_BUNDLE_VERSION:-}"
no_access_auth=0
allow_skip_unconfigured=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --url)
      prod_url=${2:?--url requires a value}
      shift 2
      ;;
    --manifest-path)
      manifest_path=${2:?--manifest-path requires a value}
      shift 2
      ;;
    --expected-version)
      expected_version=${2:?--expected-version requires a value}
      shift 2
      ;;
    --no-access-auth)
      no_access_auth=1
      shift
      ;;
    --allow-skip-unconfigured)
      allow_skip_unconfigured=1
      shift
      ;;
    *)
      echo "usage: post-deploy-check.sh [--url URL] [--manifest-path PATH] [--expected-version VER] [--no-access-auth] [--allow-skip-unconfigured]" >&2
      exit 2
      ;;
  esac
done

if [ -z "$prod_url" ]; then
  if [ "$allow_skip_unconfigured" -eq 1 ]; then
    echo "::warning::post-deploy-check: PROD_URL is unset; skipping post-deploy live check (--allow-skip-unconfigured)" >&2
    exit 0
  fi
  echo "::error::post-deploy-check: PROD_URL is required (fail-closed; pass --allow-skip-unconfigured to opt out)" >&2
  exit 1
fi

if [ "$no_access_auth" -eq 0 ]; then
  if [ -z "${CF_ACCESS_CLIENT_ID:-}" ] || [ -z "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
    if [ "$allow_skip_unconfigured" -eq 1 ]; then
      echo "::warning::post-deploy-check: CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET not configured; skipping authenticated live check (--allow-skip-unconfigured)" >&2
      exit 0
    fi
    echo "::error::post-deploy-check: CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET are required (fail-closed; pass --allow-skip-unconfigured to opt out)" >&2
    exit 1
  fi
fi

prod_url=${prod_url%/}
[[ "$manifest_path" == /* ]] || manifest_path="/$manifest_path"

tmp_dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/post-deploy-check.XXXXXX")
trap 'rm -rf "$tmp_dir"' EXIT

read -r -a delays <<< "${POST_DEPLOY_RETRY_DELAYS:-2 4}"
curl_headers=()
if [ "$no_access_auth" -eq 0 ]; then
  curl_headers+=(-H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID}" -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET}")
fi

fetch_endpoint() {
  local target_url=$1 hdr_out=$2 body_out=$3 status="" attempt rc=0
  for attempt in 1 2 3; do
    : > "$hdr_out"
    : > "$body_out"
    rc=0
    status=$(curl -sS --max-time 20 -D "$hdr_out" -o "$body_out" -w '%{http_code}' "${curl_headers[@]}" "$target_url") || rc=$?
    if [ "$rc" -eq 0 ] && [ "$status" = "200" ]; then
      printf '%s\n' "$status"
      return 0
    fi
    if [ "$attempt" -lt 3 ]; then
      sleep "${delays[$((attempt - 1))]:-0}"
    fi
  done
  printf '%s\n' "${status:-000}"
  return 1
}

header_value() {
  local hdr_file=$1 name_lower=$2
  awk -v k="$name_lower" '
    { sub(/\r$/, "") }
    /^HTTP\// { found = ""; next }
    {
      colon = index($0, ":")
      if (colon > 1) {
        hk = tolower(substr($0, 1, colon - 1))
        if (hk == k) {
          hv = substr($0, colon + 1)
          gsub(/^[ \t]+|[ \t]+$/, "", hv)
          found = hv
        }
      }
    }
    END { print found }
  ' "$hdr_file"
}

root_hdr="$tmp_dir/root.hdr"
root_body="$tmp_dir/root.body"
root_status=$(fetch_endpoint "${prod_url}/" "$root_hdr" "$root_body") || {
  echo "::error::post-deploy-check: GET ${prod_url}/ returned HTTP ${root_status} (expected 200)" >&2
  exit 1
}

fail=0
check_hdr_exact() {
  local name=$1 expected=$2 actual
  actual=$(header_value "$root_hdr" "$name")
  if [ "${actual,,}" != "${expected,,}" ]; then
    echo "::error::post-deploy-check: header $name mismatch: got '${actual}' expected '${expected}'" >&2
    fail=1
  fi
}

check_hdr_exact "cross-origin-opener-policy" "same-origin"
check_hdr_exact "cross-origin-embedder-policy" "require-corp"
check_hdr_exact "cross-origin-resource-policy" "same-origin"
check_hdr_exact "x-content-type-options" "nosniff"

csp=$(header_value "$root_hdr" "content-security-policy")
if [ -z "$csp" ] || [[ "$csp" != *"default-src 'self'"* ]] || [[ "$csp" != *"frame-ancestors 'none'"* ]]; then
  echo "::error::post-deploy-check: Content-Security-Policy missing required directives (got '${csp}')" >&2
  fail=1
fi

robots=$(header_value "$root_hdr" "x-robots-tag")
if [[ "${robots,,}" != *"noindex"* ]]; then
  echo "::error::post-deploy-check: X-Robots-Tag missing noindex (got '${robots}')" >&2
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  exit 1
fi

manifest_hdr="$tmp_dir/manifest.hdr"
manifest_body="$tmp_dir/manifest.body"
manifest_status=$(fetch_endpoint "${prod_url}${manifest_path}" "$manifest_hdr" "$manifest_body") || {
  echo "::error::post-deploy-check: GET ${prod_url}${manifest_path} returned HTTP ${manifest_status} (expected 200)" >&2
  exit 1
}

if ! jq -e --arg exp "$expected_version" '
  type == "object"
  and (.bundle | type) == "object"
  and (.bundle.version | type) == "string" and (.bundle.version | length) > 0
  and ($exp == "" or .bundle.version == $exp)
  and (.engine | type) == "object"
  and (.engine.wasm | type) == "object"
  and (.engine.wasm.url | type) == "string" and (.engine.wasm.url | startswith("/assets/"))
  and (.engine.wasm.sha256 | type) == "string" and (.engine.wasm.sha256 | test("^[0-9a-f]{64}$"))
  and (.seedPack | type) == "object"
  and (.seedPack.url | type) == "string" and (.seedPack.url | startswith("/assets/"))
  and (.dllPack | type) == "object"
  and (.dllPack.url | type) == "string" and (.dllPack.url | startswith("/assets/"))
  and (.lazy | type) == "array"
' "$manifest_body" >/dev/null 2>&1; then
  echo "::error::post-deploy-check: live manifest at ${prod_url}${manifest_path} failed integrity check" >&2
  exit 1
fi

live_ver=$(jq -r '.bundle.version' "$manifest_body")
lazy_count=$(jq -r '.lazy | length' "$manifest_body")
echo "post-deploy-check: OK (url=${prod_url} root=200 headers=verified manifest_version=${live_ver} lazy=${lazy_count})"
