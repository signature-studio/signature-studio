#!/usr/bin/env bash
# tools/harness/worker/export-patch.sh
# Loaded strictly from immutable $MAIN_SHA after .git hardening; exports binary diff patch + base metadata.
set -euo pipefail

: "${ISSUE:?ISSUE is required}"
: "${BASE_SHA:?BASE_SHA is required}"
: "${BASE_BRANCH:?BASE_BRANCH is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"

fail_export() {
  echo "$1" >&2
  mkdir -p "$RUNNER_TEMP/out"
  if [[ "${ISSUE:-}" =~ ^[1-9][0-9]*$ ]]; then
    rm -f "$RUNNER_TEMP/out/meta.json"
    printf '{"issue":%s,"stage":"export","exportOk":false}\n' "$ISSUE" > "$RUNNER_TEMP/out/meta.json"
  fi
  [ -n "${GITHUB_OUTPUT:-}" ] && printf 'ok=false\n' >> "$GITHUB_OUTPUT" || true
  exit 0
}

[[ "$ISSUE" =~ ^[1-9][0-9]*$ ]] || fail_export "export-patch: invalid ISSUE: $ISSUE"
[[ "$BASE_SHA" =~ ^[0-9a-f]{40}$ ]] || fail_export "export-patch: invalid BASE_SHA: $BASE_SHA"
[[ "$BASE_BRANCH" =~ ^(main|agent/issue-[1-9][0-9]*)$ ]] || fail_export "export-patch: invalid BASE_BRANCH: $BASE_BRANCH"
[ -d .git ] && [ ! -L .git ] || fail_export "export-patch: invalid .git directory"

mkdir -p "$RUNNER_TEMP/out"
rm -f "$RUNNER_TEMP/out/pr.patch" "$RUNNER_TEMP/out/base-sha.txt" "$RUNNER_TEMP/out/base-branch.txt" "$RUNNER_TEMP/out/meta.json"
printf '{"issue":%s,"stage":"export","exportOk":false}\n' "$ISSUE" > "$RUNNER_TEMP/out/meta.json"

HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent \
GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 \
  git -c diff.noprefix=false -c diff.mnemonicPrefix=false -c diff.renames=false \
      -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null \
      diff --no-ext-diff --no-textconv --no-renames --src-prefix=a/ --dst-prefix=b/ --binary \
      "$BASE_SHA...HEAD" > "$RUNNER_TEMP/out/pr.patch"

if [ ! -s "$RUNNER_TEMP/out/pr.patch" ]; then
  fail_export "worker: empty diff"
fi

printf '%s\n' "$BASE_SHA" > "$RUNNER_TEMP/out/base-sha.txt"
printf '%s\n' "$BASE_BRANCH" > "$RUNNER_TEMP/out/base-branch.txt"
rm -f "$RUNNER_TEMP/out/meta.json"
printf '{"issue":%s,"stage":"export","exportOk":true}\n' "$ISSUE" > "$RUNNER_TEMP/out/meta.json"
[ -n "${GITHUB_OUTPUT:-}" ] && printf 'ok=true\n' >> "$GITHUB_OUTPUT" || true
