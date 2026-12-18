#!/usr/bin/env bash
# run-e2e: install E2E dependencies and execute tools/e2e scenarios + judge.jq.
# pull_request / merge_group (unless C-03 trusted-operator HEAD mode): run.mjs & judge.jq execute from a detached origin/main worktree.
# Otherwise (push / trusted-operator HEAD mode): execute the checkout's tools/e2e; HEAD mode still judges with origin/main judge.jq.
# env: E2E_USE_HEAD, PW_CACHE_HIT, APP_DIST_ARTIFACT, E2E_ARGS, REPORT_ONLY, GITHUB_EVENT_NAME, RUNNER_TEMP
set -euo pipefail
E2E_USE_HEAD=${E2E_USE_HEAD:-}
PW_CACHE_HIT=${PW_CACHE_HIT:-}
APP_DIST_ARTIFACT=${APP_DIST_ARTIFACT:-}
REPORT_ONLY=${REPORT_ONLY:-}
# E2E_ARGS is word-split exactly like the former unquoted inputs.e2e-args expansion (no globbing).
read -r -a e2e_args <<< "${E2E_ARGS:-}"
scrub=(env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY -u GH_TOKEN -u GITHUB_TOKEN)
if { [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ] || [ "${GITHUB_EVENT_NAME:-}" = "merge_group" ]; } && [ "$E2E_USE_HEAD" != "true" ]; then
  git rev-parse --verify origin/main^{commit} >/dev/null
  tm="$RUNNER_TEMP/trusted-e2e"
  trap 'bash tools/harness/setup-trusted-ref.sh cleanup "$tm"' EXIT
  bash tools/harness/setup-trusted-ref.sh create "$tm" --ref origin/main >/dev/null
  [ -n "$APP_DIST_ARTIFACT" ] || { "${scrub[@]}" npm ci --prefix app && "${scrub[@]}" npm run build --prefix app; }
  "${scrub[@]}" npm ci --prefix "$tm/app" && "${scrub[@]}" npm ci --prefix "$tm/tools/e2e"
  [ "$PW_CACHE_HIT" = "true" ] || "${scrub[@]}" npx --prefix "$tm/tools/e2e" playwright install chromium
  mkdir -p "$tm/lift/out-app"
  rm -rf "$tm/app/dist" "$tm/app/worker" "$tm/lift/out-app/bundle" "$tm/lift/out-app/host"
  ln -s "$PWD/app/dist" "$tm/app/dist"
  ln -s "$PWD/app/worker" "$tm/app/worker"
  ln -s "$PWD/lift/out-app/bundle" "$tm/lift/out-app/bundle"
  ln -s "$PWD/lift/out-app/host" "$tm/lift/out-app/host"
  "${scrub[@]}" node "$tm/tools/e2e/run.mjs" "${e2e_args[@]}" > "$RUNNER_TEMP/e2e.jsonl"
  [ "$REPORT_ONLY" = "true" ] || jq -e -s -f "$tm/tools/e2e/judge.jq" "$RUNNER_TEMP/e2e.jsonl"
else
  [ "$E2E_USE_HEAD" != "true" ] || echo "run-e2e: executing trusted-operator HEAD tools/e2e (C-03 verified)"
  "${scrub[@]}" npm ci --prefix app
  [ -n "$APP_DIST_ARTIFACT" ] || "${scrub[@]}" npm run build --prefix app
  "${scrub[@]}" npm ci --prefix tools/e2e
  [ "$PW_CACHE_HIT" = "true" ] || "${scrub[@]}" npx --prefix tools/e2e playwright install chromium
  "${scrub[@]}" node tools/e2e/run.mjs "${e2e_args[@]}" > "$RUNNER_TEMP/e2e.jsonl"
  judge_jq=tools/e2e/judge.jq
  if [ "$E2E_USE_HEAD" = "true" ]; then
    git rev-parse --verify origin/main^{commit} >/dev/null
    git show origin/main:tools/e2e/judge.jq > "$RUNNER_TEMP/trusted-judge.jq"
    judge_jq="$RUNNER_TEMP/trusted-judge.jq"
  fi
  [ "$REPORT_ONLY" = "true" ] || jq -e -s -f "$judge_jq" "$RUNNER_TEMP/e2e.jsonl"
fi
