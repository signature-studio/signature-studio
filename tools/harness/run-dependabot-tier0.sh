#!/usr/bin/env bash
# tools/harness/run-dependabot-tier0.sh
# Runs trusted main-branch guards, modular specs, strict diff-review against origin/$base_ref...FETCH_HEAD,
# stages a fail-closed 3-way merge in $RUNNER_TEMP/dep-app when app/harness changed, and runs C-21 npm audit
# with bounded 3x retry on transient errors (cleaning up $dep_app on failure).
set -euo pipefail
unset ACTIONS_RUNTIME_TOKEN ACTIONS_RUNTIME_URL ACTIONS_CACHE_URL ACTIONS_RESULTS_URL ACTIONS_CACHE_SERVICE_V2 ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL GH_TOKEN GITHUB_TOKEN GITHUB_ENV GITHUB_PATH GH_APP_CLIENT_ID GH_APP_PEM GH_REVIEW_APP_CLIENT_ID GH_REVIEW_APP_PEM APP_PRIVATE_KEY OPENCODE_API_KEY OPENCODE_OIDC_CLIENT_ID AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_REGION AWS_DEFAULT_REGION AWS_ENDPOINT_URL RUNS_ON_S3_BUCKET_CACHE RUNS_ON_S3_BUCKET_ENDPOINT RUNS_ON_S3_FORCE_PATH_STYLE R2_CACHE_ASSETS_ACCESS_KEY_ID R2_CACHE_ASSETS_SECRET_ACCESS_KEY R2_ARTIFACT_ACCESS_KEY_ID R2_ARTIFACT_SECRET_ACCESS_KEY CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
for _dep_env_var in $(compgen -e | grep -E '^(ACTIONS|AWS|R2|RUNS_ON_S3|CLOUDFLARE|GH_APP|GH_REVIEW_APP|OPENCODE)_' || true); do
  unset "$_dep_env_var"
done
unset _dep_env_var

script_dir=$(cd "$(dirname "$0")" && pwd)
resolve_json="$RUNNER_TEMP/resolve.json"
[ -s "$resolve_json" ] || { echo "run-dependabot-tier0: missing $resolve_json" >&2; exit 1; }
ok=$(jq -r '.ok // false' "$resolve_json")
allowed=$(jq -r '.allowedFiles // false' "$resolve_json")
if [ "$ok" != "true" ] || [ "$allowed" != "true" ]; then
  reason=$(jq -r '.reason // "resolve check not satisfied" | gsub("[\\r\\n]+"; " ")' "$resolve_json")
  echo "run-dependabot-tier0: validation failed (ok=$ok allowedFiles=$allowed reason=$reason)" >&2
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf 'Dependabot Tier-0 validation failed (`ok=%s`, `allowedFiles=%s`): %s\n' "$ok" "$allowed" "$reason" >> "$GITHUB_STEP_SUMMARY"
  fi
  exit 1
fi

pr=$(jq -er '.prNumber' "$resolve_json")
head_sha=$(jq -er '.headSha' "$resolve_json")
base_ref=$(jq -er '.baseRef' "$resolve_json")
app_changed=$(jq -r '.appOrHarnessChanged // false' "$resolve_json")

if [ "$(GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git rev-parse --is-shallow-repository)" = "true" ]; then
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 \
    git -c credential.helper= -c http.https://github.com/.extraheader= fetch --no-tags --unshallow origin "+refs/heads/$base_ref:refs/remotes/origin/$base_ref"
fi
test "$(GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git rev-parse --is-shallow-repository)" = "false"
GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 \
  git -c credential.helper= -c http.https://github.com/.extraheader= fetch --no-tags origin "refs/pull/$pr/head"
test "$(GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git rev-parse FETCH_HEAD)" = "$head_sha"
merge_base=$(GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git merge-base "origin/$base_ref" FETCH_HEAD) || {
  echo "run-dependabot-tier0: failed to compute merge-base between origin/$base_ref and FETCH_HEAD ($head_sha)" >&2
  exit 1
}
[[ "$merge_base" =~ ^[0-9a-f]{40}$ ]] || {
  echo "run-dependabot-tier0: unexpected merge-base output: $merge_base" >&2
  exit 1
}

wt="$RUNNER_TEMP/pr-head"
test_rt=$(mktemp -d "$RUNNER_TEMP/test-rt.XXXXXX")
cleanup() {
  git worktree remove --force "$wt" 2>/dev/null || rm -rf "$wt"
  rm -rf "$test_rt"
}
trap cleanup EXIT
git worktree add --detach "$wt" FETCH_HEAD

diff_list="$test_rt/am-files.z"
git -C "$wt" diff -z --no-renames --name-only --diff-filter=AM "origin/$base_ref...HEAD" > "$diff_list"
mapfile -d '' am_files < "$diff_list"
if [ "${#am_files[@]}" -gt 0 ]; then
  (cd "$wt" && bash "${GITHUB_WORKSPACE:-$PWD}/guard/scan.sh" "${am_files[@]}")
fi

bash guard/flags.sh "$merge_base" FETCH_HEAD
[ -f guard/deploy-lint.sh ] || { echo "run-dependabot-tier0: missing required guard/deploy-lint.sh" >&2; exit 1; }
bash guard/deploy-lint.sh
npm ci --prefix pm-work/project-bridge
npm run check --prefix pm-work/project-bridge
[ -f spec/ci/guard.test.mjs ] || { echo "run-dependabot-tier0: missing required spec/ci/guard.test.mjs" >&2; exit 1; }
[ -f spec/ci/workflows.test.mjs ] || { echo "run-dependabot-tier0: missing required spec/ci/workflows.test.mjs" >&2; exit 1; }
[ -f spec/ci/ledger.test.mjs ] || { echo "run-dependabot-tier0: missing required spec/ci/ledger.test.mjs" >&2; exit 1; }

# Runs modular V3 specs AND all remaining pure-repo specs.
dep_tier0_specs=()
for _spec in spec/bridge/*.test.mjs spec/harness/*.test.mjs spec/ci/*.test.mjs spec/*.test.mjs tools/e2e/test/*.test.mjs pm-work/tools/gen-wave-plugins.test.mjs; do
  [ -f "$_spec" ] || continue
  case "$_spec" in
    spec/external-extract.test.mjs|spec/external-inno-legacy.test.mjs|spec/external-inno-small.test.mjs)
      continue
      ;;
  esac
  dep_tier0_specs+=("$_spec")
done
unset _spec
[ "${#dep_tier0_specs[@]}" -gt 0 ] || { echo "run-dependabot-tier0: no pure-repo specs discovered" >&2; exit 1; }
env -u GH_TOKEN -u GITHUB_TOKEN -u GH_CONFIG_DIR -u NODE_TEST_CONTEXT -u NODE_TEST_WORKER_ID \
  RUNNER_TEMP="$test_rt" \
  GITHUB_EVENT_NAME=issue_comment \
  JUDGE_IN_SPEC=1 \
  GIT_NO_REPLACE_OBJECTS=1 \
  GIT_CONFIG_NOSYSTEM=1 \
  GIT_CONFIG_GLOBAL=/dev/null \
  GIT_ATTR_NOSYSTEM=1 \
  GIT_CONFIG_PARAMETERS="'diff.noprefix=false' 'diff.mnemonicPrefix=false' 'diff.renames=false' 'core.quotePath=false' 'core.fsmonitor=false' 'core.hooksPath=/dev/null' 'core.attributesFile=/dev/null'" \
  node --test "${dep_tier0_specs[@]}"
node "$script_dir/diff-review.mjs" --base "origin/$base_ref" --head FETCH_HEAD --strict

if [ "$app_changed" = "true" ]; then
  dep_app="$RUNNER_TEMP/dep-app"
  git worktree remove --force "$dep_app" 2>/dev/null || rm -rf "$dep_app"
  git worktree prune
  merged_tree=$(GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git merge-tree --write-tree "origin/$base_ref" FETCH_HEAD) || {
    echo "run-dependabot-tier0: 3-way merge of PR #$pr ($head_sha) onto origin/$base_ref conflicted (fail closed)" >&2
    exit 1
  }
  merged_tree=${merged_tree%%$'\n'*}
  [[ "$merged_tree" =~ ^[0-9a-f]{40}$ ]] || {
    echo "run-dependabot-tier0: unexpected merge-tree output: $merged_tree" >&2
    exit 1
  }
  merged_commit=$(
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    GIT_AUTHOR_NAME=dependabot-merge GIT_AUTHOR_EMAIL=dependabot-merge@invalid \
    GIT_COMMITTER_NAME=dependabot-merge GIT_COMMITTER_EMAIL=dependabot-merge@invalid \
    git commit-tree "$merged_tree" -p "$(git rev-parse "origin/$base_ref")" -p FETCH_HEAD -m "merge PR #$pr onto origin/$base_ref"
  )
  git worktree add --detach "$dep_app" "$merged_commit"
fi

# C-21: Fail-closed npm audit gate for Dependabot PRs touching package*.json
# (audits the 3-way merged $dep_app tree when staged; 3x bounded retry on transient registry/network errors).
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
      echo "run-dependabot-tier0: npm audit ($pkg_dir) transient error on attempt $attempt/$max_attempts; retrying in ${attempt}s..." >&2
      sleep "$attempt"
      attempt=$((attempt + 1))
      continue
    fi
    printf '%s\n' "$out" >&2
    return "$rc"
  done
}

for _audit_pkg in app pm-work/project-bridge tools/e2e; do
  _audit_diff=$(git diff --no-renames --name-only "origin/$base_ref...FETCH_HEAD" -- "$_audit_pkg/package.json" "$_audit_pkg/package-lock.json")
  if [ -n "$_audit_diff" ]; then
    _audit_root="$wt"
    if [ "$app_changed" = "true" ]; then
      _audit_root="$dep_app"
    fi
    _audit_rc=0
    run_npm_audit_pkg "$_audit_root/$_audit_pkg" || _audit_rc=$?
    if [ "$_audit_rc" -ne 0 ]; then
      if [ "$app_changed" = "true" ] && [ -e "$dep_app" ]; then
        git worktree remove --force "$dep_app" 2>/dev/null || rm -rf "$dep_app"
        git worktree prune 2>/dev/null || true
      fi
      exit "$_audit_rc"
    fi
  fi
done
unset _audit_pkg _audit_diff _audit_root _audit_rc
