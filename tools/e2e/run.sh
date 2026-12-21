#!/usr/bin/env bash
# E2E entry (Issue #1407, #1485). Usage: bash tools/e2e/run.sh [--scenarios smoke | --area <領域>] [--only ID[,ID]] [--shard i/n] [--repeat n] [--budget 40m] [--list] [--displays 4k-dpr1,4k-dpr2,4k-random,dpr:1.25] [--shots DIR] > e2e.jsonl
# Needs: tools/e2e/node_modules (npm ci there), Chromium (npx playwright install chromium there), app/node_modules (npm ci --prefix app),
# and the bundle lift/out-app/bundle/{raw,br}/ss-Oz (ss-build bundle). app/dist is built here (npm --prefix app run build) only when app/dist/index.html is missing.
# The stdout is the JSON lines; the log (and the build log) goes to stderr.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
for d in "$here/node_modules/playwright" "$repo/app/node_modules/wrangler"; do
  if [ ! -e "$d" ]; then echo "run.sh: missing $d" >&2; exit 2; fi
done
cd "$repo"
if [ ! -e "$repo/app/dist/index.html" ]; then
  echo "run.sh: app/dist/index.html is missing; building it (npm --prefix app run build)" >&2
  npm --prefix app run build 1>&2 || exit $?
  if [ ! -e "$repo/app/dist/index.html" ]; then echo "run.sh: missing $repo/app/dist/index.html after the build" >&2; exit 2; fi
fi
exec node "$here/run.mjs" "$@"
