#!/usr/bin/env bash
# tools/harness-v2/detect-engine-scope.sh
# Replaces top-level on.pull_request.paths in engine-build.yml (preserving L-105 scope parity while always
# reporting Merge Gate (engine-build)): includes lift/, ci/, inputs/, app/scripts/, app/src/bundle/, tools/installer-*.mjs,
# tools/place-plugin-dlls.mjs, tools/external-inputs/, tools/plugin-layout/, engine-build.yml, .github/actions/, and tools/harness-v2/{run-engine,extract}-*.sh. App/harness PRs run perf-gate in app-ci.yml.
set -euo pipefail

BASE="HEAD~1"
ENG_BASE=""
case "${GITHUB_EVENT_NAME:-}" in
  pull_request)
    BASE="origin/${GITHUB_BASE_REF:?GITHUB_BASE_REF required}"
    if ! git rev-parse --verify "${BASE}^{commit}" >/dev/null 2>&1 && [ -n "${GITHUB_EVENT_PATH:-}" ] && [ -f "$GITHUB_EVENT_PATH" ]; then
      BASE=$(jq -er '.pull_request.base.sha' "$GITHUB_EVENT_PATH")
    fi
    ;;
  merge_group)
    BASE=$(jq -er '.merge_group.base_sha' "${GITHUB_EVENT_PATH:?GITHUB_EVENT_PATH required}")
    mg_ref=$(jq -r '.merge_group.base_ref // ""' "$GITHUB_EVENT_PATH")
    mg_branch=${mg_ref#refs/heads/}
    if [ -n "$mg_branch" ] && git rev-parse --verify "origin/${mg_branch}^{commit}" >/dev/null 2>&1; then
      ENG_BASE="origin/$mg_branch"
    elif git rev-parse --verify "origin/main^{commit}" >/dev/null 2>&1; then
      ENG_BASE="origin/main"
    elif [ -n "$mg_branch" ] || git remote get-url origin >/dev/null 2>&1; then
      echo "detect-engine-scope: failed to resolve origin/${mg_branch:-main} or origin/main on merge_group (fail-closed)" >&2
      exit 1
    fi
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

ENG_BASE=${ENG_BASE:-$BASE}
eng_diff=$(git diff --name-only "$ENG_BASE"...HEAD -- lift/ ci/ inputs/ app/scripts/ app/src/bundle/ 'tools/installer-*.mjs' tools/place-plugin-dlls.mjs tools/external-inputs/ tools/plugin-layout/ .github/workflows/engine-build.yml .github/actions/ 'tools/harness-v2/run-engine-*.sh' 'tools/harness-v2/extract-*.sh')
eng=$([ -n "$eng_diff" ] && echo true || echo false)
echo "detect-engine-scope: event=${GITHUB_EVENT_NAME:-local} base=$BASE eng_base=$ENG_BASE engine_changed=$eng"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "engine_changed=$eng" >> "$GITHUB_OUTPUT"
fi
