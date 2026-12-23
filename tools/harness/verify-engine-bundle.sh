#!/usr/bin/env bash
# tools/harness/verify-engine-bundle.sh [--static-only]
# Verifies internal bundle consistency: manifest, brotli asset SHA-256 + SHA256SUMS integrity,
# recursive raw/br tree walk, and (unless --static-only on push:main exact bundle-hit fast-path)
# boot telemetry + <=15s boot gate and welcome-flow (startStalls == 0).
set -euo pipefail

static_only=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --static-only)
      static_only=true
      shift
      ;;
    *)
      echo "usage: verify-engine-bundle.sh [--static-only]" >&2
      exit 2
      ;;
  esac
done

jq -e --arg o resources/System/Internet/error-offline.html \
  '(.lazy | any(.path == $o)) and (.lazy | any(.path == "seed/resources/System/Languages/de.moe")) and (.lazy | any(.path == "seed/resources/System/Languages/de.svg")) and (.lazy | any(.path | test("^ilsvg_x64\\.[0-9a-f]+\\.wasm$")))' \
  lift/out-app/bundle/raw/ss-Oz/manifest.json

node -e '
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const bundleRoot = "lift/out-app/bundle";
const manifestPath = path.join(bundleRoot, "raw/ss-Oz/manifest.json");
const brDir = path.join(bundleRoot, "br/ss-Oz");
const sha256Buf = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const manifestBuf = fs.readFileSync(manifestPath);
const manifest = JSON.parse(manifestBuf.toString("utf8"));

const MAX_SEED_PACK_BYTES = 256 * 1024 * 1024;
const MAX_ASSET_BYTES = 1024 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{64}$/;
const brHashes = new Map();

function decodeAssetFilename(label, url) {
  if (typeof url !== "string" || !url.startsWith("/assets/ss-Oz/")) throw new Error(`unexpected ${label}.url: ${url}`);
  const decoded = decodeURIComponent(url.slice("/assets/ss-Oz/".length));
  if (!decoded || decoded === "." || decoded === ".." || decoded.includes("..") || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
    throw new Error(`unsafe filename in ${label}.url: ${url}`);
  }
  return decoded;
}

function verifyAsset(label, item, maxBytes) {
  if (!item || typeof item !== "object") throw new Error(`missing ${label}`);
  const decoded = decodeAssetFilename(label, item.url);
  if (item.compression !== "br") throw new Error(`unexpected ${label}.compression: ${item.compression}`);
  if (!Number.isSafeInteger(item.size) || item.size <= 0 || item.size > maxBytes) throw new Error(`invalid ${label}.size`);
  if (typeof item.sha256 !== "string" || !SHA_RE.test(item.sha256)) throw new Error(`invalid ${label}.sha256`);
  const brPath = path.join(brDir, decoded);
  const st = fs.lstatSync(brPath);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(`missing regular br file: ${brPath}`);
  const brBuf = fs.readFileSync(brPath);
  if (item.encodedSize !== undefined && (!Number.isSafeInteger(item.encodedSize) || brBuf.length !== item.encodedSize)) {
    throw new Error(`${label} encodedSize mismatch`);
  }
  brHashes.set(`br/ss-Oz/${decoded}`, sha256Buf(brBuf));
  const raw = zlib.brotliDecompressSync(brBuf, { maxOutputLength: Math.min(item.size, maxBytes) });
  if (raw.length !== item.size) throw new Error(`${label} size mismatch`);
  if (sha256Buf(raw) !== item.sha256) throw new Error(`${label} sha256 mismatch`);
  return raw;
}

const sp = manifest.seedPack;
if (!sp || typeof sp.url !== "string" || !/^\/assets\/ss-Oz\/(seed\.[0-9a-f]{12}\.sspack)$/.test(sp.url)) {
  throw new Error("invalid seedPack.url");
}
const rawSeed = verifyAsset("seedPack", sp, MAX_SEED_PACK_BYTES);
if (rawSeed.length < 12 || rawSeed.subarray(0, 8).toString("latin1") !== "SSSEEDP1") throw new Error("invalid SSSEEDP1 magic");
const hdrLen = rawSeed.readUInt32LE(8);
if (12 + hdrLen > rawSeed.length) throw new Error("truncated SSSEEDP1 header");
const hdr = JSON.parse(rawSeed.subarray(12, 12 + hdrLen).toString("utf8"));
const paths = new Set((hdr.files || []).map((f) => f && f.path));
for (const req of ["seed/resources/Artwork/Fonts/Cuprum/Cuprum.ttf", "seed/resources/Data/Templates/Other/Blocks/Blocks.flp"]) {
  if (!paths.has(req)) throw new Error(`seedPack missing required entry: ${req}`);
}

verifyAsset("engine.wasm", manifest.engine && manifest.engine.wasm, MAX_ASSET_BYTES);
verifyAsset("dllPack", manifest.dllPack, MAX_ASSET_BYTES);
if (!Array.isArray(manifest.lazy)) throw new Error("manifest.lazy must be an array");
for (const item of manifest.lazy) verifyAsset(`lazy(${item && (item.path || item.name) || "unknown"})`, item, MAX_ASSET_BYTES);

const sumsPath = path.join(bundleRoot, "SHA256SUMS");
const sumsSt = fs.lstatSync(sumsPath);
if (!sumsSt.isFile() || sumsSt.isSymbolicLink() || sumsSt.size === 0) throw new Error("missing SHA256SUMS");
const sumEntries = new Map();
for (const rawLine of fs.readFileSync(sumsPath, "utf8").split(/\r?\n/)) {
  if (!rawLine) continue;
  const m = /^([0-9a-f]{64})  (.+)$/.exec(rawLine);
  if (!m) throw new Error(`malformed SHA256SUMS line: ${rawLine}`);
  const [, expectedSha, rel] = m;
  if (rel.startsWith("/") || rel.includes("..") || rel.includes("\\") || rel.includes("\0") || sumEntries.has(rel)) {
    throw new Error(`unsafe/dup SHA256SUMS path: ${rel}`);
  }
  sumEntries.set(rel, expectedSha);
  let actualSha = brHashes.get(rel);
  if (!actualSha) {
    const full = path.join(bundleRoot, rel);
    const fst = fs.lstatSync(full);
    if (!fst.isFile() || fst.isSymbolicLink()) throw new Error(`SHA256SUMS missing file: ${rel}`);
    actualSha = rel === "raw/ss-Oz/manifest.json" ? sha256Buf(manifestBuf) : sha256Buf(fs.readFileSync(full));
  }
  if (actualSha !== expectedSha) throw new Error(`SHA256SUMS mismatch for ${rel}`);
}
for (const [rel, sha] of [["raw/ss-Oz/manifest.json", sha256Buf(manifestBuf)], ...brHashes.entries()]) {
  if (sumEntries.get(rel) !== sha) throw new Error(`SHA256SUMS missing entry for ${rel}`);
}
let walkedFiles = 0;
function walkBundleTree(relDir) {
  const fullDir = path.join(bundleRoot, relDir);
  const dirSt = fs.lstatSync(fullDir);
  if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) throw new Error(`invalid bundle directory: ${relDir}`);
  for (const ent of fs.readdirSync(fullDir)) {
    const rel = `${relDir}/${ent}`;
    const full = path.join(bundleRoot, rel);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) throw new Error(`unexpected symlink in bundle tree: ${rel}`);
    if (st.isDirectory()) walkBundleTree(rel);
    else if (st.isFile()) {
      walkedFiles += 1;
      if (!sumEntries.has(rel)) {
        if (/^raw\/[^/]+\/build-stats\.json$/.test(rel) && st.size > 0 && st.size <= 65536) {
          const parsedStats = JSON.parse(fs.readFileSync(full, "utf8"));
          if (!parsedStats || typeof parsedStats !== "object" || Array.isArray(parsedStats)) throw new Error(`invalid ${rel}`);
        } else {
          throw new Error(`unlisted file in bundle tree: ${rel}`);
        }
      }
    } else throw new Error(`non-regular entry in bundle tree: ${rel}`);
  }
}
walkBundleTree("raw");
walkBundleTree("br");
console.log(`verify-engine-bundle: verified ${brHashes.size} brotli assets and ${sumEntries.size} SHA256SUMS entries (${walkedFiles} files)`);
'

if [ "$static_only" = "true" ]; then
  echo "verify-engine-bundle: --static-only complete (skipping redundant runtime boot/welcome-flow on push:main bundle hit)"
  exit 0
fi

boot_rc=0
node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/ss-Oz" > "${RUNNER_TEMP:?RUNNER_TEMP required}/boot.json" || boot_rc=$?
if [ -s "$RUNNER_TEMP/boot.json" ]; then
  jq -c '{elapsedMs, timelineIdle, samples, coldMs, state, standIn, error, loadavg}' "$RUNNER_TEMP/boot.json" 2>/dev/null \
    | sed 's/^/verify-engine-bundle: boot telemetry: /' || true
fi
if [ "$boot_rc" -ne 0 ] || ! jq -e '.error == null and .standIn == false and .state == "engine-idle" and .elapsedMs != null and .elapsedMs <= 15000' "$RUNNER_TEMP/boot.json" >/dev/null; then
  echo "verify-engine-bundle: boot gate failed (rc=$boot_rc)" >&2
  [ -f "$RUNNER_TEMP/boot.json" ] && cat "$RUNNER_TEMP/boot.json" >&2 || true
  exit 1
fi

flow_rc=0
node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/ss-Oz" > "$RUNNER_TEMP/flow.jsonl" || flow_rc=$?
if [ "$flow_rc" -ne 0 ] || ! jq -e -s 'length == 4 and ([.[].flow] == ["A","B","C","D"]) and all(.[]; .error == null and .trapped == false and .state == "engine-idle" and .opened and .welcomeClosed and (.startStalls // 0) == 0)' "$RUNNER_TEMP/flow.jsonl" >/dev/null; then
  echo "verify-engine-bundle: welcome-flow gate failed (rc=$flow_rc)" >&2
  [ -f "$RUNNER_TEMP/flow.jsonl" ] && cat "$RUNNER_TEMP/flow.jsonl" >&2 || true
  exit 1
fi
