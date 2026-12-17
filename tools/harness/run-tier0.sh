#!/usr/bin/env bash
# tools/harness/run-tier0.sh
# Clean Harness V3 Tier-0 Fast Gate:
# - Scope detection (engine_changed, app_or_harness_changed, sha)
# - Scoped npm audit on changed package*.json
# - guard/scan.sh, guard/flags.sh, guard/deploy-lint.sh
# - app fmt/lint/build/test/worker-test (when app_or_harness_changed)
# - pm-work/project-bridge check
# - oxlint + oxfmt --check on tools/harness/ & spec/{bridge,harness,ci}/
# - modular spec/{bridge,harness,ci}/*.test.mjs (+ pure-repo specs)
# - diff-review.mjs --strict on pull_request
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
BASE="HEAD~1"
ENG_BASE=""

if [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ]; then
  BASE="origin/${GITHUB_BASE_REF:?GITHUB_BASE_REF required}"
  if ! git rev-parse --verify "${BASE}^{commit}" >/dev/null 2>&1 && [ -n "${GITHUB_EVENT_PATH:-}" ] && [ -f "$GITHUB_EVENT_PATH" ]; then
    BASE=$(jq -er '.pull_request.base.sha' "$GITHUB_EVENT_PATH")
  fi
elif [ "${GITHUB_EVENT_NAME:-}" = "merge_group" ]; then
  BASE=$(jq -er '.merge_group.base_sha' "${GITHUB_EVENT_PATH:?GITHUB_EVENT_PATH required}")
  mg_ref=$(jq -r '.merge_group.base_ref // ""' "$GITHUB_EVENT_PATH")
  mg_branch=${mg_ref#refs/heads/}
  if [ -n "$mg_branch" ] && git rev-parse --verify "origin/${mg_branch}^{commit}" >/dev/null 2>&1; then
    ENG_BASE="origin/$mg_branch"
  elif git rev-parse --verify "origin/main^{commit}" >/dev/null 2>&1; then
    ENG_BASE="origin/main"
  else
    echo "run-tier0: cannot resolve origin/${mg_branch:-main} on merge_group (fail-closed)" >&2
    exit 1
  fi
elif [ "${GITHUB_EVENT_NAME:-}" = "push" ] && [ -n "${GITHUB_EVENT_PATH:-}" ] && [ -f "$GITHUB_EVENT_PATH" ]; then
  before=$(jq -r '.before // ""' "$GITHUB_EVENT_PATH")
  if [ -n "$before" ] && [ "$before" != "0000000000000000000000000000000000000000" ] && git rev-parse --verify "${before}^{commit}" >/dev/null 2>&1; then
    BASE="$before"
  fi
fi

ENG_BASE=${ENG_BASE:-$BASE}
eng_diff=$(git diff --name-only "$ENG_BASE"...HEAD -- \
  lift/ ci/ inputs/ app/scripts/ app/src/bundle/ \
  'tools/installer-*.mjs' tools/place-plugin-dlls.mjs tools/external-inputs/ tools/plugin-layout/ \
  .github/workflows/ci.yml .github/workflows/app-ci.yml .github/workflows/engine-build.yml .github/actions/ \
  'tools/harness/run-engine-*.sh' 'tools/harness/extract-*.sh' tools/harness/bundle-cache-key.sh tools/harness/verify-engine-bundle.sh)
app_diff=$(git diff --name-only "$BASE"...HEAD -- \
  app/ guard/ tools/e2e/ tools/ab/ tools/harness/ tools/perf-gate/ spec/ \
  .github/workflows/ci.yml .github/workflows/app-ci.yml .github/workflows/engine-build.yml .github/actions/)

eng=$([ -n "$eng_diff" ] && echo true || echo false)
app=$([ -n "$app_diff" ] && echo true || echo false)
sha=${GITHUB_SHA:-$(git rev-parse HEAD)}

scrub_run() {
  env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY "$@"
}

# C-21: Scoped fail-closed npm audit when package*.json changes (3x bounded retry on transient registry/network errors).
run_npm_audit_pkg() {
  local pkg_dir="$1"
  local attempt=1
  local max_attempts=3
  local out=""
  local rc=0
  while true; do
    rc=0
    out=$(scrub_run npm audit --prefix "$pkg_dir" --audit-level=high --registry=https://registry.npmjs.org/ 2>&1) || rc=$?
    if [ "$rc" -eq 0 ]; then
      [ -n "$out" ] && printf '%s\n' "$out"
      return 0
    fi
    case "$out" in
      *'# npm audit report'*)
        printf '%s\n' "$out" >&2
        return "$rc"
        ;;
    esac
    if [ "$attempt" -lt "$max_attempts" ] && grep -qiE 'audit endpoint returned an error|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ESOCKETTIMEDOUT|EPIPE|FETCH_ERROR|E(429|50[0-4])([^0-9A-Za-z]|$)|socket hang up|HTTP[[:space:]]+(429|50[0-4])([^0-9]|$)|(^|[^0-9A-Za-z])(429|50[0-4])[[:space:]]+(Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)|npm warn audit (429|50[0-4])([^0-9]|$)' <<<"$out"; then
      echo "run-tier0: npm audit ($pkg_dir) transient error on attempt $attempt/$max_attempts; retrying in ${attempt}s..." >&2
      sleep "$attempt"
      attempt=$((attempt + 1))
      continue
    fi
    printf '%s\n' "$out" >&2
    return "$rc"
  done
}

for pkg_dir in app pm-work/project-bridge tools/e2e; do
  if [ -n "$(git diff --no-renames --name-only "$BASE"...HEAD -- "$pkg_dir/package.json" "$pkg_dir/package-lock.json")" ]; then
    run_npm_audit_pkg "$pkg_dir"
  fi
done

if [ "$app" = "true" ] || [ ! -d app/node_modules ]; then
  scrub_run npm ci --prefix app
fi
if [ "$app" = "true" ]; then
  scrub_run npm run fmt:check --prefix app
  scrub_run npm run lint --prefix app
  scrub_run npm run build --prefix app
  scrub_run npm test --prefix app
  scrub_run npm run test:worker --prefix app
fi

scrub_run bash guard/scan.sh
scrub_run bash guard/flags.sh "$BASE" HEAD
if [ -f guard/deploy-lint.sh ]; then
  scrub_run bash guard/deploy-lint.sh
fi
if [ -f spec/guard.test.sh ]; then
  scrub_run bash spec/guard.test.sh
fi
if [ -f spec/workflow.test.sh ]; then
  scrub_run bash spec/workflow.test.sh --workflow-only
fi

scrub_run npm ci --prefix pm-work/project-bridge
scrub_run npm run check --prefix pm-work/project-bridge

# Lint & format-check Harness V3 JS modules and modular specs using app's pinned oxlint/oxfmt.
lint_targets=()
for d in tools/harness spec/bridge spec/harness spec/ci; do
  [ -d "$d" ] && lint_targets+=("$d")
done
if [ "${#lint_targets[@]}" -gt 0 ]; then
  if [ ! -x app/node_modules/.bin/oxlint ] || [ ! -x app/node_modules/.bin/oxfmt ]; then
    echo "run-tier0: missing required pinned app/node_modules/.bin/{oxlint,oxfmt} binaries (fail-closed)" >&2
    exit 1
  fi
  scrub_run app/node_modules/.bin/oxlint --deny-warnings "${lint_targets[@]}"
  scrub_run app/node_modules/.bin/oxfmt -c app/.oxfmtrc.json --check "${lint_targets[@]}"
fi

# Run modular V3 behavioral specs (including guard & workflow-policy suites) and pure-repo root specs.
# Run harness/CI specs under the scrubbed worker-judge environment (GITHUB_EVENT_NAME=issue_comment, JUDGE_IN_SPEC=1,
# isolated git config) so ambient runner/git state regressions fail fast in Tier-0.
if [ -d spec/ci ]; then
  [ -f spec/ci/guard.test.mjs ] || { echo "run-tier0: missing required spec/ci/guard.test.mjs" >&2; exit 1; }
  [ -f spec/ci/workflow-policy.test.mjs ] || { echo "run-tier0: missing required spec/ci/workflow-policy.test.mjs" >&2; exit 1; }
fi

scrubbed_specs=()
for pat in spec/ci/*.test.mjs spec/harness/*.test.mjs spec/harness-v2.test.mjs; do
  [ -f "$pat" ] || continue
  scrubbed_specs+=("$pat")
done
if [ "${#scrubbed_specs[@]}" -gt 0 ]; then
  env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY \
    -u GH_TOKEN -u GITHUB_TOKEN -u GH_CONFIG_DIR \
    -u NODE_TEST_CONTEXT -u NODE_TEST_WORKER_ID \
    GITHUB_EVENT_NAME=issue_comment \
    JUDGE_IN_SPEC=1 \
    GIT_NO_REPLACE_OBJECTS=1 \
    GIT_CONFIG_NOSYSTEM=1 \
    GIT_CONFIG_GLOBAL=/dev/null \
    GIT_ATTR_NOSYSTEM=1 \
    GIT_CONFIG_PARAMETERS="'diff.noprefix=false' 'diff.mnemonicPrefix=false' 'diff.renames=false' 'core.quotePath=false' 'core.fsmonitor=false' 'core.hooksPath=/dev/null' 'core.attributesFile=/dev/null'" \
    node --test "${scrubbed_specs[@]}"
fi

test_files=()
for pat in spec/bridge/*.test.mjs spec/*.test.mjs tools/e2e/test/*.test.mjs pm-work/tools/gen-wave-plugins.test.mjs; do
  [ -f "$pat" ] || continue
  case "$pat" in
    spec/harness-v2.test.mjs|spec/external-extract.test.mjs|spec/external-inno-legacy.test.mjs|spec/external-inno-small.test.mjs)
      continue
      ;;
  esac
  test_files+=("$pat")
done
[ "${#scrubbed_specs[@]}" -gt 0 ] || [ "${#test_files[@]}" -gt 0 ] || { echo "run-tier0: no test specs found" >&2; exit 1; }
if [ "${#test_files[@]}" -gt 0 ]; then
  env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY \
    -u GH_TOKEN -u GITHUB_TOKEN -u GH_CONFIG_DIR -u NODE_TEST_CONTEXT -u NODE_TEST_WORKER_ID \
    node --test "${test_files[@]}"
fi

if [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ] && [ -n "${GITHUB_EVENT_PATH:-}" ] && [ -f "$GITHUB_EVENT_PATH" ]; then
  pr_spec="${RUNNER_TEMP:-/tmp}/pr-spec.md"
  if [ "$(jq -r '.pull_request.user.login // ""' "$GITHUB_EVENT_PATH")" = "dependabot[bot]" ]; then
    : > "$pr_spec"
  else
    jq -r '"\(.pull_request.title // "")\n\n\(.pull_request.body // "")"' "$GITHUB_EVENT_PATH" > "$pr_spec"
  fi
  scrub_run node "$script_dir/diff-review.mjs" --base "$BASE" --head HEAD --spec "$pr_spec" --strict
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  printf 'engine_changed=%s\napp_or_harness_changed=%s\nsha=%s\n' "$eng" "$app" "$sha" >> "$GITHUB_OUTPUT"
elif [ "${CI:-}" = "true" ]; then
  echo "run-tier0: GITHUB_OUTPUT is unset in CI" >&2
  exit 1
fi
