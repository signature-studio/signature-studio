#!/usr/bin/env bash
# tools/harness/verify-deploy-head.sh
# Rollback-safe, non-starving production deploy verification (GHS-06, C-07):
# - Exact match with live origin/main -> allow.
# - Commits strictly ahead only outside PROD_RUNTIME_SCOPE_RE -> allow immediately.
# - Commits strictly ahead inside PROD_RUNTIME_SCOPE_RE -> refuse ONLY if any commit
#   strictly ahead ($sha..$live) has ALREADY completed a successful production deploy job
#   ("Deploy Production*" or "deploy-prod"); allow while newer commits are still building/
#   queued/failed so slow engine builds never starve during active merges.
# - Fail closed on API error, diverged/non-ahead history, or truncated compare/run pages.
set -euo pipefail

repo=${GH_REPO:-${GITHUB_REPOSITORY:-}}
sha=${GITHUB_SHA:-}
[ -n "$repo" ] || { echo "verify-deploy-head: GH_REPO or GITHUB_REPOSITORY required" >&2; exit 2; }
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "verify-deploy-head: invalid GITHUB_SHA: $sha" >&2; exit 1; }

read -r -a delays <<< "${VERIFY_DEPLOY_RETRY_DELAYS:-2 4 8}"
read -r -a workflows <<< "${VERIFY_DEPLOY_WORKFLOWS:-ci.yml engine-build.yml app-ci.yml}"

# Returns: 0 with valid JSON on stdout; 44 on explicit HTTP 404; 1 on other errors.
gh_api_json() {
  local endpoint=$1 validate_jq=$2 out="" err="" rc=0 attempt
  local err_file
  err_file=$(mktemp "${RUNNER_TEMP:-/tmp}/verify-deploy-err.XXXXXX")
  for attempt in 1 2 3 4; do
    rc=0
    out=$(gh api "$endpoint" 2>"$err_file") || rc=$?
    if [ "$rc" -eq 0 ] && jq -e "$validate_jq" >/dev/null 2>&1 <<<"$out"; then
      rm -f "$err_file"
      printf '%s\n' "$out"
      return 0
    fi
    err=$(cat "$err_file" 2>/dev/null || true)
    if grep -qE 'HTTP[[:space:]]+404|404 Not Found' <<<"$err"; then
      rm -f "$err_file"
      return 44
    fi
    out=""
    if [ "$attempt" -lt 4 ]; then
      sleep "${delays[$((attempt - 1))]:-0}"
    fi
  done
  rm -f "$err_file"
  return 1
}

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

cmp_rc=0
cmp_json=$(gh_api_json "repos/$repo/compare/${sha}...${live}" 'type == "object" and (.status | type) == "string"') || cmp_rc=$?
if [ "$cmp_rc" -ne 0 ] || [ -z "$cmp_json" ]; then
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

# Narrow production runtime scope (GHS-06): strictly paths affecting deployed Worker, static assets, or engine bundle.
PROD_RUNTIME_SCOPE_RE='^(app/(src|worker|shared|public|scripts)/|app/(index\.html|package\.json|package-lock\.json|vite\.config\.ts|wrangler\.jsonc|cloudflare\.config\.ts|tsconfig[^/]*\.json)$|lift/|ci/|inputs/|tools/(installer-.*|place-plugin-dlls)\.mjs$|tools/(external-inputs|plugin-layout)/|tools/harness/((run-engine-|extract-|bundle-cache-key|verify-engine-bundle).*\.sh)$|tools/harness-v2/((run-engine-|extract-).*\.sh)$|\.github/workflows/(ci|engine-build|app-ci)\.yml$|\.github/actions/(setup-engine-[^/]+|setup-external-extra|deploy-worker|setup-r2)/action\.yml$)'

in_scope=$(jq -r --arg re "$PROD_RUNTIME_SCOPE_RE" '
  [.files[] | (.filename, (.previous_filename // empty)) | select(test($re))] | unique | .[]
' <<<"$cmp_json")

file_count=$(jq -r '.files | length' <<<"$cmp_json")
if [ -z "$in_scope" ]; then
  echo "verify-deploy-head: allowing deploy for GITHUB_SHA=$sha (live origin/main=$live is $total_commits commit(s) ahead across $file_count non-prod-runtime file(s))"
  exit 0
fi

sample=$(printf '%s\n' "$in_scope" | awk 'NR <= 5' | paste -sd ', ' -)

if ! jq -e --argjson n "$total_commits" '
  (.commits | type) == "array"
  and (.commits | length) == $n
  and all(.commits[]; (.sha | type) == "string" and (.sha | test("^[0-9a-f]{40}$")))
' >/dev/null <<<"$cmp_json"; then
  echo "::error::verify-deploy-head: refusing stale production deploy (compare $sha...$live commit list missing, malformed, or truncated; in prod runtime scope: $sample)" >&2
  exit 1
fi

ahead_shas_json=$(jq -c --arg self "$sha" '[.commits[].sha | select(. != $self)] | unique' <<<"$cmp_json")
base_commit_epoch=$(jq -r '
  ((.base_commit.commit.committer.date // .merge_base_commit.commit.committer.date // empty)
    | select(test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$"))
    | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601)
  // (
    [.commits[] | (.commit.committer.date // .commit.author.date // empty)]
    | map(select(test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$")) | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601)
    | if length > 0 then min else "" end
  )
' <<<"$cmp_json")

max_run_pages=3
checked_workflows=0

for wf in "${workflows[@]}"; do
  page=1
  while [ "$page" -le "$max_run_pages" ]; do
    runs_rc=0
    runs_json=$(gh_api_json "repos/$repo/actions/workflows/${wf}/runs?branch=main&event=push&per_page=100&page=${page}" 'type == "object" and (.workflow_runs | type) == "array"') || runs_rc=$?
    if [ "$runs_rc" -eq 44 ] && [ "$page" -eq 1 ]; then
      break
    fi
    if [ "$runs_rc" -ne 0 ]; then
      echo "::error::verify-deploy-head: failed to list main-push runs for $wf on $repo (fail-closed; in prod runtime scope: $sample)" >&2
      exit 1
    fi
    if [ "$page" -eq 1 ]; then
      checked_workflows=$((checked_workflows + 1))
    fi

    matching_runs=$(jq -r --argjson ahead "$ahead_shas_json" --arg self "$sha" '
      .workflow_runs[]
      | (.head_sha // "") as $rsha
      | select(($rsha | length) == 40 and $rsha != $self and ($ahead | index($rsha)) != null)
      | select((.status // "") != "queued" and (.status // "") != "waiting" and (.status // "") != "pending")
      | select((.id | type) == "number")
      | "\(.id)\t\($rsha)"
    ' <<<"$runs_json")

    if [ -n "$matching_runs" ]; then
      while IFS=$'\t' read -r run_id run_sha; do
        [ -n "$run_id" ] || continue
        jobs_rc=0
        jobs_json=$(gh_api_json "repos/$repo/actions/runs/${run_id}/jobs?per_page=100" 'type == "object" and (.jobs | type) == "array" and ((.total_count == null) or ((.total_count | type) == "number" and .total_count <= (.jobs | length)))') || jobs_rc=$?
        if [ "$jobs_rc" -ne 0 ]; then
          echo "::error::verify-deploy-head: failed to inspect jobs for $wf run $run_id on $repo (fail-closed; in prod runtime scope: $sample)" >&2
          exit 1
        fi
        deployed_job=$(jq -r '
          [.jobs[]
            | select(
                (.name | type) == "string"
                and ((.name | startswith("Deploy Production")) or .name == "deploy-prod")
                and .status == "completed"
                and .conclusion == "success"
              )
            | .name
          ][0] // ""
        ' <<<"$jobs_json")
        if [ -n "$deployed_job" ]; then
          echo "::error::verify-deploy-head: refusing rollback production deploy (GITHUB_SHA=$sha superseded by already-deployed commit $run_sha via $wf run $run_id job '$deployed_job'; in prod runtime scope: $sample)" >&2
          exit 1
        fi
      done <<<"$matching_runs"
    fi

    run_count=$(jq -r '.workflow_runs | length' <<<"$runs_json")
    if [ "$run_count" -lt 100 ]; then
      break
    fi
    oldest_run_epoch=$(jq -r '
      [.workflow_runs[] | (.created_at // empty)]
      | map(select(test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$")) | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601)
      | if length > 0 then min else "" end
    ' <<<"$runs_json")
    if [ -n "$base_commit_epoch" ] && [ -n "$oldest_run_epoch" ] && [ "$oldest_run_epoch" -lt $((base_commit_epoch - 86400)) ]; then
      break
    fi
    if [ "$page" -eq "$max_run_pages" ]; then
      echo "::error::verify-deploy-head: refusing stale production deploy ($wf main-push run history truncated at $((max_run_pages * 100)) runs; in prod runtime scope: $sample)" >&2
      exit 1
    fi
    page=$((page + 1))
  done
done

if [ "$checked_workflows" -eq 0 ]; then
  echo "::error::verify-deploy-head: none of the configured deploy workflows exist on $repo (fail-closed; in prod runtime scope: $sample)" >&2
  exit 1
fi

echo "verify-deploy-head: allowing deploy for GITHUB_SHA=$sha (live origin/main=$live is $total_commits commit(s) ahead in prod runtime scope [$sample], but no newer commit has completed a production deploy yet)"
