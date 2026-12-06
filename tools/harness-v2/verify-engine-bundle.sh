#!/usr/bin/env bash
# tools/harness-v2/verify-engine-bundle.sh
# Verifies bundle manifest, brotli seedPack integrity/contents, boot latency (<=15s), and welcome-flow (startStalls == 0).
set -euo pipefail

jq -e --arg o resources/System/Internet/error-offline.html --rawfile a lift/harness/web/pack.args \
  '(.lazy | any(.path == $o)) and (.lazy | any(.path == "seed/resources/System/Languages/de.moe")) and (.lazy | any(.path == "seed/resources/System/Languages/de.svg")) and (.lazy | any(.path | test("^ilsvg_x64\\.[0-9a-f]+\\.wasm$"))) and ([$a | split("\n")[] | select(test("^lift/out-app/plugins/")) | split("=")[1]] - [.lazy[].path] == [])' \
  lift/out-app/bundle/raw/ss-Oz/manifest.json

node -e '
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const manifest = JSON.parse(fs.readFileSync("lift/out-app/bundle/raw/ss-Oz/manifest.json", "utf8"));
const sp = manifest.seedPack;
if (!sp || typeof sp.url !== "string") throw new Error("missing seedPack.url");
const m = /^\/assets\/ss-Oz\/(seed\.[0-9a-f]{12}\.sspack)$/.exec(sp.url);
if (!m) throw new Error(`unexpected seedPack.url: ${sp.url}`);
if (sp.compression !== "br") throw new Error(`unexpected seedPack.compression: ${sp.compression}`);
const MAX_SEED_PACK_BYTES = 256 * 1024 * 1024;
if (!Number.isSafeInteger(sp.size) || sp.size <= 0 || sp.size > MAX_SEED_PACK_BYTES) throw new Error(`invalid seedPack.size: ${sp.size}`);
const brPath = path.join("lift/out-app/bundle/br/ss-Oz", m[1]);
const brBuf = fs.readFileSync(brPath);
const raw = zlib.brotliDecompressSync(brBuf, { maxOutputLength: Math.min(sp.size, MAX_SEED_PACK_BYTES) });
if (raw.length !== sp.size) throw new Error(`seedPack size mismatch: ${raw.length} !== ${sp.size}`);
const sha = crypto.createHash("sha256").update(raw).digest("hex");
if (sha !== sp.sha256) throw new Error(`seedPack sha256 mismatch: ${sha} !== ${sp.sha256}`);
if (raw.length < 12 || raw.subarray(0, 8).toString("latin1") !== "SSSEEDP1") throw new Error("invalid SSSEEDP1 magic");
const hdrLen = raw.readUInt32LE(8);
if (12 + hdrLen > raw.length) throw new Error("truncated SSSEEDP1 header");
const hdr = JSON.parse(raw.subarray(12, 12 + hdrLen).toString("utf8"));
const paths = new Set((hdr.files || []).map((f) => f && f.path));
for (const req of [
  "seed/resources/Artwork/Fonts/Cuprum/Cuprum.ttf",
  "seed/resources/Data/Templates/Other/Blocks/Blocks.flp",
]) {
  if (!paths.has(req)) throw new Error(`seedPack missing required entry: ${req}`);
}
'

node tools/boot-check/boot-bundle.mjs "$PWD/lift/out-app/bundle/raw/ss-Oz" > "${RUNNER_TEMP:?RUNNER_TEMP required}/boot.json"
jq -e '.error == null and .standIn == false and .state == "engine-idle" and .elapsedMs != null and .elapsedMs <= 15000' "$RUNNER_TEMP/boot.json"

node tools/smoke/welcome-flow.mjs "$PWD/lift/out-app/bundle/raw/ss-Oz" > "$RUNNER_TEMP/flow.jsonl"
jq -e -s 'length == 4 and ([.[].flow] == ["A","B","C","D"]) and all(.[]; .error == null and .trapped == false and .state == "engine-idle" and .opened and .welcomeClosed and (.startStalls // 0) == 0)' "$RUNNER_TEMP/flow.jsonl"
