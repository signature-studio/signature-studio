#!/usr/bin/env bash
# tools/harness-v2/detect-engine-scope.sh
# Replaces top-level on.pull_request.paths in engine-build.yml (preserving L-105 scope parity while always
# reporting Merge Gate (engine-build)): includes lift/, ci/, inputs/, app/scripts/, app/src/bundle/, tools/installer-*.mjs,
# tools/external-inputs/, tools/plugin-layout/, engine-build.yml, .github/actions/, and tools/harness-v2/{run-engine,extract}-*.sh. App/harness PRs run perf-gate in app-ci.yml.
set -euo pipefail

BASE="HEAD~1"
case "${GITHUB_EVENT_NAME:-}" in
  pull_request)
    BASE="origin/${GITHUB_BASE_REF:?GITHUB_BASE_REF required}"
    if ! git rev-parse --verify "${BASE}^{commit}" >/dev/null 2>&1 && [ -n "${GITHUB_EVENT_PATH:-}" ] && [ -f "$GITHUB_EVENT_PATH" ]; then
      BASE=$(jq -er '.pull_request.base.sha' "$GITHUB_EVENT_PATH")
    fi
    ;;
  merge_group)
    BASE=$(jq -er '.merge_group.base_sha' "${GITHUB_EVENT_PATH:?GITHUB_EVENT_PATH required}")
    ;;
  push)
    if [ -n "${GITHUB_EVENT_PATH:-}" ] && [ -f "$GITHUB_EVENT_PATH" ]; then
      before=$(jq -r '.before // ""' "$GITHUB_EVENT_PATH")
      if [ -n "$before" ] && [ "$before" != "0000000000000000000000000000000000000000" ] && git rev-parse --verify "${before}^{commit}" >/dev/null 2>&1; then
        BASE="$before"
      fi
    fi
    ;;
esac

eng_diff=$(git diff --name-only "$BASE"...HEAD -- lift/ ci/ inputs/ app/scripts/ app/src/bundle/ 'tools/installer-*.mjs' tools/external-inputs/ tools/plugin-layout/ .github/workflows/engine-build.yml .github/actions/ 'tools/harness-v2/run-engine-*.sh' 'tools/harness-v2/extract-*.sh')
eng=$([ -n "$eng_diff" ] && echo true || echo false)
echo "detect-engine-scope: event=${GITHUB_EVENT_NAME:-local} base=$BASE engine_changed=$eng"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "engine_changed=$eng" >> "$GITHUB_OUTPUT"
fi
