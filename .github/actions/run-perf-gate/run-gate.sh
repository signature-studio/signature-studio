#!/usr/bin/env bash
# run-perf-gate: execute the always-on L-105 performance regression gate.
# pull_request / merge_group: tools/perf-gate/run.mjs + its deps run from a detached origin/main worktree (full C-03 transitive lock).
# env: PW_CACHE_HIT, GITHUB_EVENT_NAME, GITHUB_STEP_SUMMARY, RUNNER_TEMP
set -euo pipefail
PW_CACHE_HIT=${PW_CACHE_HIT:-}
scrub=(env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY)
if [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ] || [ "${GITHUB_EVENT_NAME:-}" = "merge_group" ]; then
  git rev-parse --verify origin/main^{commit} >/dev/null
  tm="$RUNNER_TEMP/trusted-perf"
  trap 'bash tools/harness/setup-trusted-ref.sh cleanup "$tm"' EXIT
  bash tools/harness/setup-trusted-ref.sh create "$tm" --ref origin/main >/dev/null
  "${scrub[@]}" npm ci --prefix "$tm/app"
  "${scrub[@]}" npm ci --prefix "$tm/tools/e2e"
  if [ "$PW_CACHE_HIT" != "true" ]; then
    "${scrub[@]}" npx --prefix "$tm/tools/e2e" playwright install chromium
  fi
  mkdir -p "$tm/lift/out-app"
  rm -rf "$tm/app/dist" "$tm/app/worker" "$tm/lift/out-app/bundle" "$tm/lift/out-app/host"
  ln -s "$PWD/app/dist" "$tm/app/dist"
  ln -s "$PWD/app/worker" "$tm/app/worker"
  ln -s "$PWD/lift/out-app/bundle" "$tm/lift/out-app/bundle"
  ln -s "$PWD/lift/out-app/host" "$tm/lift/out-app/host"
  "${scrub[@]}" node "$tm/tools/perf-gate/run.mjs" --summary "$GITHUB_STEP_SUMMARY" --out "$RUNNER_TEMP/perf-gate.json"
else
  "${scrub[@]}" npm ci --prefix app
  "${scrub[@]}" npm ci --prefix tools/e2e
  if [ "$PW_CACHE_HIT" != "true" ]; then
    "${scrub[@]}" npx --prefix tools/e2e playwright install chromium
  fi
  "${scrub[@]}" node tools/perf-gate/run.mjs --summary "$GITHUB_STEP_SUMMARY" --out "$RUNNER_TEMP/perf-gate.json"
fi
