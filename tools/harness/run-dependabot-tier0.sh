#!/usr/bin/env bash
# tools/harness/run-dependabot-tier0.sh
# Runs trusted main-branch guards, modular specs, strict diff-review, and stages a 3-way merged worktree
# for Dependabot PRs in $RUNNER_TEMP/dep-app with all secrets scrubbed.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
for _dep_env_var in $(compgen -e | grep -E '^(ACTIONS|AWS|R2|RUNS_ON_S3|CLOUDFLARE|GH_APP|GH_REVIEW_APP|OPENCODE)_' || true); do
  unset "$_dep_env_var"
done
unset GH_TOKEN GITHUB_TOKEN GITHUB_ENV GITHUB_PATH APP_PRIVATE_KEY _dep_env_var

resolve_json="${RUNNER_TEMP:?RUNNER_TEMP required}/resolve.json"
[ -s "$resolve_json" ] || { echo "run-dependabot-tier0: missing $resolve_json" >&2; exit 1; }
ok=$(jq -r '.ok // false' "$resolve_json")
allowed=$(jq -r '.allowedFiles // false' "$resolve_json")
if [ "$ok" != "true" ] || [ "$allowed" != "true" ]; then
  echo "run-dependabot-tier0: validation failed (ok=$ok allowedFiles=$allowed)" >&2
  exit 1
fi

pr=$(jq -er '.prNumber' "$resolve_json")
head_sha=$(jq -er '.headSha' "$resolve_json")
base_ref=$(jq -er '.baseRef' "$resolve_json")
app_changed=$(jq -r '.appOrHarnessChanged // false' "$resolve_json")

GIT_TERMINAL_PROMPT=0 git -c credential.helper= -c http.https://github.com/.extraheader= fetch --no-tags origin "refs/pull/$pr/head"
test "$(git rev-parse FETCH_HEAD)" = "$head_sha"

wt="$RUNNER_TEMP/pr-head"
test_rt=$(mktemp -d "$RUNNER_TEMP/test-rt.XXXXXX")
cleanup() {
  git worktree remove --force "$wt" 2>/dev/null || rm -rf "$wt"
  rm -rf "$test_rt"
}
trap cleanup EXIT
git worktree add --detach "$wt" FETCH_HEAD

mapfile -d '' am_files < <(git -C "$wt" diff -z --no-renames --name-only --diff-filter=ACMR "origin/$base_ref...HEAD")
if [ "${#am_files[@]}" -gt 0 ]; then
  (cd "$wt" && bash "${GITHUB_WORKSPACE:-$PWD}/guard/scan.sh" "${am_files[@]}")
fi

bash guard/flags.sh "origin/$base_ref" FETCH_HEAD
bash guard/deploy-lint.sh
npm ci --prefix pm-work/project-bridge
npm run check --prefix pm-work/project-bridge

dep_specs=()
for _spec in spec/bridge/*.test.mjs spec/harness/*.test.mjs spec/ci/*.test.mjs spec/*.test.mjs tools/e2e/test/*.test.mjs; do
  [ -f "$_spec" ] || continue
  case "$_spec" in
    spec/external-extract.test.mjs|spec/external-inno-legacy.test.mjs|spec/external-inno-small.test.mjs) continue ;;
  esac
  dep_specs+=("$_spec")
done
unset _spec
[ "${#dep_specs[@]}" -gt 0 ] || { echo "run-dependabot-tier0: no pure-repo specs discovered" >&2; exit 1; }
env -u NODE_TEST_CONTEXT -u NODE_TEST_WORKER_ID RUNNER_TEMP="$test_rt" node --test "${dep_specs[@]}"
node "$script_dir/diff-review.mjs" --base "origin/$base_ref" --head FETCH_HEAD --strict

if [ "$app_changed" = "true" ]; then
  dep_app="$RUNNER_TEMP/dep-app"
  git worktree remove --force "$dep_app" 2>/dev/null || rm -rf "$dep_app"
  git worktree prune
  merged_tree=$(GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git merge-tree --write-tree "origin/$base_ref" FETCH_HEAD) || {
    echo "run-dependabot-tier0: 3-way merge of PR #$pr conflicted (fail closed)" >&2
    exit 1
  }
  merged_tree=${merged_tree%%$'\n'*}
  [[ "$merged_tree" =~ ^[0-9a-f]{40}$ ]] || { echo "run-dependabot-tier0: unexpected merge-tree output" >&2; exit 1; }
  merged_commit=$(
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    GIT_AUTHOR_NAME=dependabot-merge GIT_AUTHOR_EMAIL=dependabot-merge@invalid \
    GIT_COMMITTER_NAME=dependabot-merge GIT_COMMITTER_EMAIL=dependabot-merge@invalid \
    git commit-tree "$merged_tree" -p "$(git rev-parse "origin/$base_ref")" -p FETCH_HEAD -m "merge PR #$pr onto origin/$base_ref"
  )
  git worktree add --detach "$dep_app" "$merged_commit"
  env -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY npm ci --prefix "$dep_app/app"
  env -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY npm run fmt:check --prefix "$dep_app/app"
  env -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY npm run lint --prefix "$dep_app/app"
  env -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY npm run build --prefix "$dep_app/app"
  env -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY npm test --prefix "$dep_app/app"
  env -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY npm run test:worker --prefix "$dep_app/app"
  rm -rf app/dist
  mkdir -p app
  cp -a "$dep_app/app/dist" app/dist
fi
