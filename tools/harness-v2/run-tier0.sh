#!/usr/bin/env bash
# tools/harness-v2/run-tier0.sh
# Runs Tier-0 Fast Gate for app-ci.yml (both normal push/pull_request and secret-free Step 2 Dependabot issue_comment).
# In issue_comment mode, expects Step 1 (dependabot-pr.mjs resolve && run-dependabot-tier0.sh) to have run first to validate main guards/specs and stage $RUNNER_TEMP/dep-app.
set -euo pipefail

if [ "${GITHUB_EVENT_NAME:-}" = "issue_comment" ]; then
  unset ACTIONS_RUNTIME_TOKEN ACTIONS_RUNTIME_URL ACTIONS_CACHE_URL ACTIONS_RESULTS_URL ACTIONS_CACHE_SERVICE_V2 ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL GH_TOKEN GITHUB_TOKEN GITHUB_ENV GITHUB_PATH GH_APP_CLIENT_ID GH_APP_PEM GH_REVIEW_APP_CLIENT_ID GH_REVIEW_APP_PEM APP_PRIVATE_KEY OPENCODE_API_KEY OPENCODE_OIDC_CLIENT_ID AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_REGION AWS_DEFAULT_REGION AWS_ENDPOINT_URL RUNS_ON_S3_BUCKET_CACHE RUNS_ON_S3_BUCKET_ENDPOINT RUNS_ON_S3_FORCE_PATH_STYLE R2_CACHE_ASSETS_ACCESS_KEY_ID R2_CACHE_ASSETS_SECRET_ACCESS_KEY R2_ARTIFACT_ACCESS_KEY_ID R2_ARTIFACT_SECRET_ACCESS_KEY CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
  for _dep_env_var in $(compgen -e | grep -E '^(ACTIONS|AWS|R2|RUNS_ON_S3|CLOUDFLARE|GH_APP|GH_REVIEW_APP|OPENCODE)_' || true); do
    unset "$_dep_env_var"
  done
  unset _dep_env_var
  resolve_json="${RUNNER_TEMP:?RUNNER_TEMP required}/resolve.json"
  [ -s "$resolve_json" ] || { echo "run-tier0: missing $resolve_json" >&2; exit 1; }
  dep_app="$RUNNER_TEMP/dep-app"
  cleanup_dep_app() {
    if [ -e "$dep_app" ]; then
      git worktree remove --force "$dep_app" 2>/dev/null || rm -rf "$dep_app"
      git worktree prune 2>/dev/null || true
    fi
  }
  trap cleanup_dep_app EXIT

  ok=$(jq -r '.ok // false' "$resolve_json")
  allowed=$(jq -r '.allowedFiles // false' "$resolve_json")
  eng=$(jq -r '.engineChanged // false' "$resolve_json")
  app=$(jq -r '.appOrHarnessChanged // false' "$resolve_json")
  sha=$(jq -r '.headSha // ""' "$resolve_json")

  if [ "$ok" != "true" ] || [ "$allowed" != "true" ]; then
    reason=$(jq -r '.reason // "resolve check not satisfied" | gsub("[\\r\\n]+"; " ")' "$resolve_json")
    echo "run-tier0: validation failed (ok=$ok allowedFiles=$allowed reason=$reason)" >&2
    if [ -n "${GITHUB_OUTPUT:-}" ]; then
      {
        echo "engine_changed=false"
        echo "app_or_harness_changed=false"
        echo "sha="
      } >> "$GITHUB_OUTPUT"
    fi
    exit 1
  fi

  out_eng=$([ "$eng" = "true" ] && echo true || echo false)
  out_app=$([ "$app" = "true" ] && echo true || echo false)

  if [ "$out_app" = "true" ]; then
    [ -d "$dep_app/app" ] || { echo "run-tier0: missing staged worktree $dep_app/app" >&2; exit 1; }
    if [ -n "$(git config --get-regexp '^http\..*extraheader' 2>/dev/null || true)" ]; then
      echo "run-tier0: refusing untrusted npm run with persisted git http extraheader" >&2
      exit 1
    fi
    rm -rf app/dist
    env -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY npm ci --prefix "$dep_app/app"
    env -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY npm run fmt:check --prefix "$dep_app/app"
    env -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY npm run lint --prefix "$dep_app/app"
    env -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY npm run build --prefix "$dep_app/app"
    env -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY npm test --prefix "$dep_app/app"
    env -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY npm run test:worker --prefix "$dep_app/app"
    if [ "$out_eng" != "true" ]; then
      [ -d "$dep_app/app/dist" ] && [ ! -L "$dep_app/app/dist" ] || {
        echo "run-tier0: invalid $dep_app/app/dist" >&2
        exit 1
      }
      bad_entries=$(find "$dep_app/app/dist" ! -type f ! -type d) || {
        echo "run-tier0: failed to scan $dep_app/app/dist" >&2
        exit 1
      }
      if [ -n "$bad_entries" ]; then
        echo "run-tier0: symlink or non-regular entry rejected in $dep_app/app/dist" >&2
        exit 1
      fi
      mkdir -p app
      cp -a "$dep_app/app/dist" app/dist
    fi
    cleanup_dep_app
  fi

  {
    echo "engine_changed=$out_eng"
    echo "app_or_harness_changed=$out_app"
    echo "sha=$sha"
  } >> "$GITHUB_OUTPUT"
  exit 0
fi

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
    echo "run-tier0: cannot resolve origin/${mg_branch:-main} on merge_group (fail-closed per #510)" >&2
    exit 1
  fi
elif [ "${GITHUB_EVENT_NAME:-}" = "push" ] && [ -n "${GITHUB_EVENT_PATH:-}" ] && [ -f "$GITHUB_EVENT_PATH" ]; then
  before=$(jq -r '.before // ""' "$GITHUB_EVENT_PATH")
  if [ -n "$before" ] && [ "$before" != "0000000000000000000000000000000000000000" ] && git rev-parse --verify "${before}^{commit}" >/dev/null 2>&1; then
    BASE="$before"
  fi
fi
# On merge_group, eng_diff compares against ENG_BASE (live origin/<base_ref>) so an app-only PR stacked behind an unmerged
# engine PR still detects engine changes (#510), while app_diff compares against BASE (merge_group.base_sha).
ENG_BASE=${ENG_BASE:-$BASE}
eng_diff=$(git diff --name-only "$ENG_BASE"...HEAD -- lift/ ci/ inputs/ app/scripts/ app/src/bundle/ 'tools/installer-*.mjs' tools/place-plugin-dlls.mjs tools/external-inputs/ tools/plugin-layout/ .github/workflows/engine-build.yml .github/actions/ 'tools/harness-v2/run-engine-*.sh' 'tools/harness-v2/extract-*.sh')
app_diff=$(git diff --name-only "$BASE"...HEAD -- app/ guard/ tools/e2e/ tools/ab/ tools/harness-v2/ tools/perf-gate/ spec/ .github/workflows/app-ci.yml .github/actions/)
eng=$([ -n "$eng_diff" ] && echo true || echo false)
app=$([ -n "$app_diff" ] && echo true || echo false)
sha=${GITHUB_SHA:?GITHUB_SHA required}

# C-21: Fail-closed npm audit gate scoped strictly to packages whose package*.json changed in this diff
# (3x bounded retry on transient registry/network errors; zero registry calls on unrelated PRs).
run_npm_audit_pkg() {
  local pkg_dir="$1"
  local attempt=1
  local max_attempts=3
  local out=""
  local rc=0
  while true; do
    rc=0
    out=$(env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY npm audit --prefix "$pkg_dir" --audit-level=high --registry=https://registry.npmjs.org/ 2>&1) || rc=$?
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

for _audit_pkg in app pm-work/project-bridge tools/e2e; do
  _audit_diff=$(git diff --no-renames --name-only "$BASE"...HEAD -- "$_audit_pkg/package.json" "$_audit_pkg/package-lock.json")
  if [ -n "$_audit_diff" ]; then
    run_npm_audit_pkg "$_audit_pkg"
  fi
done
unset _audit_pkg _audit_diff

if [ "$app" = "true" ]; then
  env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY npm ci --prefix app
  env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY npm run fmt:check --prefix app
  env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY npm run lint --prefix app
  env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY npm run build --prefix app
  env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY npm test --prefix app
  env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY npm run test:worker --prefix app
fi

env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY bash guard/scan.sh
env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY bash guard/flags.sh "$BASE" HEAD
env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY bash spec/guard.test.sh
env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY npm ci --prefix pm-work/project-bridge
env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY npm run check --prefix pm-work/project-bridge
env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY bash spec/workflow.test.sh --workflow-only
# Pure-repo spec/*.test.mjs wiring (CODEBASE_AUDIT.md T-02):
# - spec/harness-v2.test.mjs runs once under the scrubbed agent-v2 judge env so ambient CI/git regressions fail fast in Tier-0.
# - Every remaining pure-repo spec/*.test.mjs (plus tools/e2e/test/*.test.mjs and pm-work/tools/gen-wave-plugins.test.mjs) is
#   discovered dynamically and runs once (zero double-running with spec/workflow.test.sh).
# - Commercial-installer specs requiring R2-restored lift/out-app/external-extra/ are explicitly excluded:
#     spec/external-extract.test.mjs, spec/external-inno-legacy.test.mjs, spec/external-inno-small.test.mjs
[ -f spec/harness-v2.test.mjs ] || { echo "run-tier0: missing spec/harness-v2.test.mjs" >&2; exit 1; }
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
  node --test spec/harness-v2.test.mjs
tier0_specs=()
for _spec in spec/*.test.mjs tools/e2e/test/*.test.mjs pm-work/tools/gen-wave-plugins.test.mjs; do
  [ -f "$_spec" ] || continue
  case "$_spec" in
    spec/harness-v2.test.mjs|spec/external-extract.test.mjs|spec/external-inno-legacy.test.mjs|spec/external-inno-small.test.mjs)
      continue
      ;;
  esac
  tier0_specs+=("$_spec")
done
unset _spec
[ "${#tier0_specs[@]}" -gt 0 ] || { echo "run-tier0: no pure-repo specs discovered" >&2; exit 1; }
env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY \
  -u GH_TOKEN -u GITHUB_TOKEN -u GH_CONFIG_DIR \
  -u NODE_TEST_CONTEXT -u NODE_TEST_WORKER_ID \
  node --test "${tier0_specs[@]}"

# diff-review.mjs runs per-commit on pull_request only (skipped on merge_group and push).
if [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ]; then
  if [ "$(jq -r '.pull_request.user.login // ""' "$GITHUB_EVENT_PATH")" = "dependabot[bot]" ]; then
    : > "$RUNNER_TEMP/pr-spec.md"
  else
    jq -r '"\(.pull_request.title // "")\n\n\(.pull_request.body // "")"' "$GITHUB_EVENT_PATH" > "$RUNNER_TEMP/pr-spec.md"
  fi
  env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY node tools/harness-v2/diff-review.mjs --base "$BASE" --head HEAD --spec "$RUNNER_TEMP/pr-spec.md" --strict
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "engine_changed=$eng"
    echo "app_or_harness_changed=$app"
    echo "sha=$sha"
  } >> "$GITHUB_OUTPUT"
elif [ "${CI:-}" = "true" ]; then
  echo "run-tier0: GITHUB_OUTPUT is unset in CI" >&2
  exit 1
fi
