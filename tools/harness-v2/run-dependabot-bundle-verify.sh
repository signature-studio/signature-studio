#!/usr/bin/env bash
# tools/harness-v2/run-dependabot-bundle-verify.sh
# Fail-closed pre-validation of untrusted Dependabot bundle/app artifacts on a fresh main VM before verification gates.
set -euo pipefail
unset ACTIONS_RUNTIME_TOKEN ACTIONS_RUNTIME_URL ACTIONS_CACHE_URL ACTIONS_RESULTS_URL ACTIONS_CACHE_SERVICE_V2 ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL GH_TOKEN GITHUB_TOKEN GITHUB_ENV GITHUB_PATH GH_APP_CLIENT_ID GH_APP_PEM GH_REVIEW_APP_CLIENT_ID GH_REVIEW_APP_PEM APP_PRIVATE_KEY OPENCODE_API_KEY OPENCODE_OIDC_CLIENT_ID AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_REGION AWS_DEFAULT_REGION AWS_ENDPOINT_URL RUNS_ON_S3_BUCKET_CACHE RUNS_ON_S3_BUCKET_ENDPOINT RUNS_ON_S3_FORCE_PATH_STYLE R2_CACHE_ASSETS_ACCESS_KEY_ID R2_CACHE_ASSETS_SECRET_ACCESS_KEY R2_ARTIFACT_ACCESS_KEY_ID R2_ARTIFACT_SECRET_ACCESS_KEY CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
for _dep_env_var in $(compgen -e | grep -E '^(ACTIONS|AWS|R2|RUNS_ON_S3|CLOUDFLARE|GH_APP|GH_REVIEW_APP|OPENCODE)_' || true); do
  unset "$_dep_env_var"
done
unset _dep_env_var

for d in lift/out-app/bundle app/dist; do
  [ -d "$d" ] && [ ! -L "$d" ] || { echo "run-dependabot-bundle-verify: invalid directory $d" >&2; exit 1; }
done
bad_entries=$(find lift/out-app/bundle app/dist ! -type f ! -type d) || {
  echo "run-dependabot-bundle-verify: failed to scan untrusted artifact" >&2
  exit 1
}
if [ -n "$bad_entries" ]; then
  echo "run-dependabot-bundle-verify: symlink rejected (non-regular entry) in untrusted artifact" >&2
  exit 1
fi

node -e '
const fs = require("node:fs");
const path = require("node:path");
const manifestPath = "lift/out-app/bundle/raw/ss-Oz/manifest.json";
const brDir = "lift/out-app/bundle/br/ss-Oz";
const mst = fs.lstatSync(manifestPath);
if (!mst.isFile() || mst.isSymbolicLink()) throw new Error("manifest.json must be a regular file");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
  throw new Error("manifest.json must be a JSON object");
}
if (manifest.schema !== 1) throw new Error("manifest.schema must be 1");
const assets = [manifest.engine?.wasm, manifest.seedPack, manifest.dllPack];
if (!Array.isArray(manifest.lazy)) throw new Error("manifest.lazy must be an array");
for (const item of manifest.lazy) {
  if (!item || typeof item.name !== "string" || item.name.length === 0) {
    throw new Error("manifest.lazy item missing non-empty name");
  }
  if (typeof item.path !== "string" || item.path.length === 0) {
    throw new Error("manifest.lazy item missing non-empty path");
  }
}
assets.push(...manifest.lazy);
for (const item of assets) {
  if (!item || typeof item.url !== "string") throw new Error("manifest asset missing string url");
  if (!item.url.startsWith("/assets/ss-Oz/")) {
    throw new Error(`disallowed asset url prefix: ${item.url}`);
  }
  const rawName = item.url.slice("/assets/ss-Oz/".length);
  let decoded;
  try {
    decoded = decodeURIComponent(rawName);
  } catch {
    throw new Error(`invalid percent-encoding in url: ${item.url}`);
  }
  if (
    !decoded ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("..") ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    decoded.includes("\0")
  ) {
    throw new Error(`unsafe asset filename in url: ${item.url}`);
  }
  const brFile = path.join(brDir, decoded);
  const st = fs.lstatSync(brFile);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`missing regular br file for ${item.url}: ${brFile}`);
  }
  if (!Number.isInteger(item.encodedSize) || st.size !== item.encodedSize) {
    throw new Error(`encodedSize mismatch for ${brFile}: ${st.size} !== ${item.encodedSize}`);
  }
}
'

exec bash tools/harness-v2/verify-engine-bundle.sh
