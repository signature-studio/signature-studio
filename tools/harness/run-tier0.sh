#!/usr/bin/env bash
# tools/harness/run-tier0.sh
# Clean Harness V3 Tier-0 Fast Gate (both normal push/pull_request/merge_group AND secret-free
# Dependabot Step 2 issue_comment mode using $RUNNER_TEMP/resolve.json and $RUNNER_TEMP/dep-app):
# - Scope detection (engine_changed, app_or_harness_changed, sha)
# - Scoped npm audit on changed package*.json
# - guard/scan.sh, guard/flags.sh, guard/deploy-lint.sh
# - app fmt/lint/build/test/worker-test (when app_or_harness_changed)
# - pm-work/project-bridge check
# - oxlint + oxfmt --check on tools/harness/ & spec/{bridge,harness,ci}/
# - fail-closed spec/ci/*.test.mjs, spec/harness/*.test.mjs, spec/bridge/*.test.mjs, plus pure-repo specs
#   spec/bridge/*.test.mjs, pure-repo spec/*.test.mjs, tools/e2e/test/*.test.mjs, pm-work/tools/gen-wave-plugins.test.mjs
# - diff-review.mjs --strict on pull_request
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)

if [ "${GITHUB_EVENT_NAME:-}" = "issue_comment" ]; then
  unset ACTIONS_RUNTIME_TOKEN ACTIONS_RUNTIME_URL ACTIONS_CACHE_URL ACTIONS_RESULTS_URL ACTIONS_CACHE_SERVICE_V2 ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL GH_TOKEN GITHUB_TOKEN GITHUB_ENV GITHUB_PATH GH_APP_CLIENT_ID GH_APP_PEM GH_REVIEW_APP_CLIENT_ID GH_REVIEW_APP_PEM APP_PRIVATE_KEY OPENCODE_API_KEY OPENCODE_OIDC_CLIENT_ID AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_REGION AWS_DEFAULT_REGION AWS_ENDPOINT_URL RUNS_ON_S3_BUCKET_CACHE RUNS_ON_S3_BUCKET_ENDPOINT RUNS_ON_S3_FORCE_PATH_STYLE R2_CACHE_ASSETS_ACCESS_KEY_ID R2_CACHE_ASSETS_SECRET_ACCESS_KEY R2_ARTIFACT_ACCESS_KEY_ID R2_ARTIFACT_SECRET_ACCESS_KEY CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
  for _dep_env_var in $(compgen -e | grep -E '^(ACTIONS|AWS|R2|RUNS_ON_S3|CLOUDFLARE|GH_APP|GH_REVIEW_APP|OPENCODE)_' || true); do
    unset "$_dep_env_var"
  done
  unset _dep_env_var

  resolve_json="${RUNNER_TEMP:?RUNNER_TEMP required}/resolve.json"
  [ -s "$resolve_json" ] || { echo "run-tier0: missing $resolve_json" >&2; exit 1; }
  dep_app="$RUNNER_TEMP/dep-app"

  ok=$(jq -r '.ok // false' "$resolve_json")
  allowed=$(jq -r '.allowedFiles // false' "$resolve_json")
  eng=$(jq -r '.engineChanged // false' "$resolve_json")
  app=$(jq -r '.appOrHarnessChanged // false' "$resolve_json")
  sha=$(jq -r '.headSha // ""' "$resolve_json")

  if [ "$ok" != "true" ] || [ "$allowed" != "true" ]; then
    reason=$(jq -r '.reason // "resolve check not satisfied" | gsub("[\\r\\n]+"; " ")' "$resolve_json")
    echo "run-tier0: validation failed (ok=$ok allowedFiles=$allowed reason=$reason)" >&2
    if [ -n "${GITHUB_OUTPUT:-}" ]; then
      printf 'engine_changed=false\napp_or_harness_changed=false\nsha=\n' >> "$GITHUB_OUTPUT"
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
  fi

  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'engine_changed=%s\napp_or_harness_changed=%s\nsha=%s\n' "$out_eng" "$out_app" "$sha" >> "$GITHUB_OUTPUT"
  elif [ "${CI:-}" = "true" ]; then
    echo "run-tier0: GITHUB_OUTPUT is unset in CI" >&2
    exit 1
  fi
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
  .github/workflows/ci.yml .github/actions/ \
  'tools/harness/run-engine-*.sh' 'tools/harness/extract-*.sh' tools/harness/bundle-cache-key.sh tools/harness/verify-engine-bundle.sh)
app_diff=$(git diff --name-only "$BASE"...HEAD -- \
  app/ tools/e2e/ tools/ab/ tools/perf-gate/ tools/boot-check/ tools/smoke/ \
  .github/workflows/ci.yml .github/actions/ \
  tools/harness/setup-trusted-ref.sh tools/harness/read-endpoint.mjs \
  tools/harness/verify-deploy-head.sh tools/harness/post-deploy-check.sh \
  tools/harness/ci-plan.sh tools/harness/merge-gate.sh \
  tools/harness/detect-engine-scope.sh tools/harness/verify-merge-group.mjs \
  tools/harness/verify-push-merge-group.sh tools/harness/external-extra-mode.mjs \
  tools/harness/constants.mjs tools/harness/run-scrubbed.sh tools/harness/run-tier0.sh \
  tools/harness/dependabot-pr.mjs 'tools/harness/run-dependabot-*.sh')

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

scrub_run bash guard/scan.sh --all
scrub_run bash guard/flags.sh "$BASE" HEAD
[ -f guard/deploy-lint.sh ] || { echo "run-tier0: missing required guard/deploy-lint.sh" >&2; exit 1; }
scrub_run bash guard/deploy-lint.sh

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
  # Exclude opencode-v3.jsonc from oxfmt (oxfmt inserts trailing commas in .jsonc, which breaks strict JSON.parse after // comment stripping).
  scrub_run app/node_modules/.bin/oxfmt -c app/.oxfmtrc.json --check "${lint_targets[@]}" '!tools/harness/opencode-v3.jsonc'
fi

# Run modular V3 behavioral specs unconditionally (fail-closed if required CI specs are absent).
[ -f spec/ci/guard.test.mjs ] || { echo "run-tier0: missing required spec/ci/guard.test.mjs" >&2; exit 1; }
[ -f spec/ci/workflows.test.mjs ] || { echo "run-tier0: missing required spec/ci/workflows.test.mjs" >&2; exit 1; }
[ -f spec/ci/ledger.test.mjs ] || { echo "run-tier0: missing required spec/ci/ledger.test.mjs" >&2; exit 1; }

tier0_home=$(mktemp -d "${RUNNER_TEMP:-/tmp}/tier0-home.XXXXXX")
mkdir -p "$tier0_home/.local/share" "$tier0_home/.config"

scrubbed_specs=()
for pat in spec/ci/*.test.mjs spec/harness/*.test.mjs; do
  [ -f "$pat" ] || continue
  scrubbed_specs+=("$pat")
done
if [ "${#scrubbed_specs[@]}" -gt 0 ]; then
  env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY \
    -u GH_TOKEN -u GITHUB_TOKEN -u GH_CONFIG_DIR \
    -u NODE_TEST_CONTEXT -u NODE_TEST_WORKER_ID \
    HOME="$tier0_home" \
    XDG_DATA_HOME="$tier0_home/.local/share" \
    XDG_CONFIG_HOME="$tier0_home/.config" \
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
    HOME="$tier0_home" \
    XDG_DATA_HOME="$tier0_home/.local/share" \
    XDG_CONFIG_HOME="$tier0_home/.config" \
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
