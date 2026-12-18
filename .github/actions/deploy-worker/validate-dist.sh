#!/usr/bin/env bash
# deploy-worker: validate the downloaded app/dist overlay and forbid wrangler `build` on previews (D-01).
# env: PREVIEW_NAME, APP_DIST_ARTIFACT
set -euo pipefail
PREVIEW_NAME=${PREVIEW_NAME:-}
APP_DIST_ARTIFACT=${APP_DIST_ARTIFACT:-}
if [ -n "$APP_DIST_ARTIFACT" ]; then
  [ -d app/dist ] && [ ! -L app/dist ] && [ -f app/dist/index.html ] && [ ! -L app/dist/index.html ] || { echo "deploy-worker: invalid app/dist" >&2; exit 1; }
  bad=$(find app/dist \( -type l -o \( ! -type f ! -type d \) -o -iname '.wrangler' -o -iname 'wrangler.*' -o -iname '_worker.js' \
    -o -iname '_routes.json' -o -iname '_headers' -o -iname '_redirects' -o -iname '.assetsignore' \) -print -quit)
  [ -z "$bad" ] || { echo "deploy-worker: forbidden app/dist entry: $bad" >&2; exit 1; }
fi
[ -z "$PREVIEW_NAME" ] || node -e '
const fs = require("node:fs");
const c = JSON.parse(fs.readFileSync("app/wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "").replace(/,(\s*[}\]])/g, "$1"));
if (c.build !== undefined || Object.values(c.env ?? {}).some((e) => e && e.build !== undefined)) {
  console.error("deploy-worker: wrangler build forbidden on preview");
  process.exit(1);
}'
