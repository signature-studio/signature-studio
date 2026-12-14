#!/usr/bin/env bash
# tools/harness-v2/verify-deploy-head.sh
# Verifies GITHUB_SHA is not superseded by any deploy-scope commit on live origin/main
# after acquiring deploy-production lock (C-07) so slower stale engine deploys never
# overwrite newer app deploys, while non-deploy-scope commits (e.g. docs/ or pm-work/)
# ahead on main do not block the last deploy-scope build from deploying.
set -euo pipefail

repo=${GH_REPO:-${GITHUB_REPOSITORY:-}}
sha=${GITHUB_SHA:-}
[ -n "$repo" ] || { echo "verify-deploy-head: GH_REPO or GITHUB_REPOSITORY required" >&2; exit 2; }
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "verify-deploy-head: invalid GITHUB_SHA: $sha" >&2; exit 1; }

read -r -a delays <<< "${VERIFY_DEPLOY_RETRY_DELAYS:-2 4 8}"
live=""
for attempt in 1 2 3 4; do
  if live=$(gh api "repos/$repo/git/ref/heads/main" --jq '.object.sha' 2>/dev/null) && [[ "$live" =~ ^[0-9a-f]{40}$ ]]; then
    break
  fi
  live=""
  if [ "$attempt" -lt 4 ]; then
    sleep "${delays[$((attempt - 1))]:-0}"
  fi
done

if [ -z "$live" ]; then
  echo "::error::verify-deploy-head: failed to resolve live origin/main HEAD for $repo (fail-closed)" >&2
  exit 1
fi

if [ "$live" = "$sha" ]; then
  echo "verify-deploy-head: verified GITHUB_SHA=$sha matches live origin/main"
  exit 0
fi

# Compare GITHUB_SHA...live on origin/main; fail closed on API error, non-ahead/diverged history, or truncated files.
cmp_json=""
for attempt in 1 2 3 4; do
  if cmp_json=$(gh api "repos/$repo/compare/${sha}...${live}" 2>/dev/null) \
    && jq -e 'type == "object" and (.status | type) == "string"' >/dev/null 2>&1 <<<"$cmp_json"; then
    break
  fi
  cmp_json=""
  if [ "$attempt" -lt 4 ]; then
    sleep "${delays[$((attempt - 1))]:-0}"
  fi
done

if [ -z "$cmp_json" ]; then
  echo "::error::verify-deploy-head: failed to compare $sha...$live for $repo (fail-closed)" >&2
  exit 1
fi

status=$(jq -r '.status' <<<"$cmp_json")
ahead_by=$(jq -r 'if (.ahead_by | type) == "number" then .ahead_by else -1 end' <<<"$cmp_json")
behind_by=$(jq -r 'if (.behind_by | type) == "number" then .behind_by else -1 end' <<<"$cmp_json")
total_commits=$(jq -r 'if (.total_commits | type) == "number" then .total_commits else -1 end' <<<"$cmp_json")
if [ "$status" != "ahead" ] || [ "$behind_by" -ne 0 ] || [ "$ahead_by" -le 0 ] || [ "$ahead_by" -gt 250 ] || [ "$total_commits" -le 0 ] || [ "$total_commits" -gt 250 ]; then
  echo "::error::verify-deploy-head: refusing stale production deploy (GITHUB_SHA=$sha vs live origin/main=$live: status=$status ahead_by=$ahead_by behind_by=$behind_by total_commits=$total_commits)" >&2
  exit 1
fi

if ! jq -e '(.files | type) == "array" and (.files | length) > 0 and (.files | length) < 300 and all(.files[]; (.filename | type) == "string" and (.filename | length) > 0 and ((.previous_filename == null) or ((.previous_filename | type) == "string" and (.previous_filename | length) > 0)))' >/dev/null <<<"$cmp_json"; then
  echo "::error::verify-deploy-head: refusing stale production deploy (compare $sha...$live file list missing, empty, malformed, or truncated at >=300 files)" >&2
  exit 1
fi

# Exact union of app_diff (run-tier0.sh) and eng_diff (detect-engine-scope.sh / run-tier0.sh).
DEPLOY_SCOPE_RE='^(app/|lift/|ci/|inputs/|guard/|tools/(e2e|ab|harness-v2|perf-gate|external-inputs|plugin-layout)/|tools/(installer-.*|place-plugin-dlls)\.mjs$|spec/|\.github/(actions/|workflows/(app-ci|engine-build)\.yml$))'
in_scope=$(jq -r --arg re "$DEPLOY_SCOPE_RE" '
  [.files[] | (.filename, (.previous_filename // empty)) | select(test($re))] | unique | .[]
' <<<"$cmp_json")

if [ -n "$in_scope" ]; then
  sample=$(printf '%s\n' "$in_scope" | awk 'NR <= 5' | paste -sd ', ' -)
  echo "::error::verify-deploy-head: refusing stale production deploy (GITHUB_SHA=$sha superseded by live origin/main=$live in deploy scope: $sample)" >&2
  exit 1
fi

file_count=$(jq -r '.files | length' <<<"$cmp_json")
echo "verify-deploy-head: allowing deploy for GITHUB_SHA=$sha (live origin/main=$live is $total_commits commit(s) ahead across $file_count non-deploy-scope file(s))"
