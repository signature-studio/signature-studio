#!/usr/bin/env bash
# tools/harness/run-dependabot-bundle-verify.sh
# Fail-closed pre-validation of untrusted Dependabot bundle/app artifacts before verify-engine-bundle.sh.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
for _dep_env_var in $(compgen -e | grep -E '^(ACTIONS|AWS|R2|RUNS_ON_S3|CLOUDFLARE|GH_APP|GH_REVIEW_APP|OPENCODE)_' || true); do
  unset "$_dep_env_var"
done
unset GH_TOKEN GITHUB_TOKEN GITHUB_ENV GITHUB_PATH APP_PRIVATE_KEY _dep_env_var

for d in lift/out-app/bundle app/dist; do
  [ -d "$d" ] && [ ! -L "$d" ] || { echo "run-dependabot-bundle-verify: invalid directory $d" >&2; exit 1; }
done
bad_entries=$(find lift/out-app/bundle app/dist ! -type f ! -type d)
if [ -n "$bad_entries" ]; then
  echo "run-dependabot-bundle-verify: non-regular entry rejected in untrusted artifact" >&2
  exit 1
fi

# Fail-closed manifest & encodedSize pre-validation on untrusted artifact before running bundle verification.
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

exec bash "$script_dir/verify-engine-bundle.sh"
