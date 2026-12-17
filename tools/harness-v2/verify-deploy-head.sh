#!/usr/bin/env bash
# tools/harness-v2/verify-deploy-head.sh
# Verifies GITHUB_SHA is not superseded by an already-live newer production deploy on
# origin/main after acquiring deploy-production lock (C-07, GHS-06):
# - Exact match with live origin/main -> allow.
# - Commits ahead only outside PROD_RUNTIME_SCOPE_RE -> allow immediately.
# - Commits ahead inside PROD_RUNTIME_SCOPE_RE -> refuse ONLY if any commit strictly
#   ahead ($sha..$live) already completed a successful production deploy job in
#   engine-build.yml or app-ci.yml; allow if newer commits are still queued/running/failed
#   (L-134 trade-off: eliminates multi-hour deploy starvation while blocking rollback of
#   completed newer deploys; a partially applied failed newer deploy may be superseded).
# - Fail closed on API error, diverged/non-ahead history, or truncated responses.
set -euo pipefail

repo=${GH_REPO:-${GITHUB_REPOSITORY:-}}
sha=${GITHUB_SHA:-}
[ -n "$repo" ] || { echo "verify-deploy-head: GH_REPO or GITHUB_REPOSITORY required" >&2; exit 2; }
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "verify-deploy-head: invalid GITHUB_SHA: $sha" >&2; exit 1; }

read -r -a delays <<< "${VERIFY_DEPLOY_RETRY_DELAYS:-2 4 8}"

gh_api_json() {
  local endpoint=$1 validate_jq=$2 out="" attempt
  for attempt in 1 2 3 4; do
    if out=$(gh api "$endpoint" 2>/dev/null) \
      && jq -e "$validate_jq" >/dev/null 2>&1 <<<"$out"; then
      printf '%s\n' "$out"
      return 0
    fi
    out=""
    if [ "$attempt" -lt 4 ]; then
      sleep "${delays[$((attempt - 1))]:-0}"
    fi
  done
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

# Compare GITHUB_SHA...live on origin/main; fail closed on API error, non-ahead/diverged history, or truncated files.
if ! cmp_json=$(gh_api_json "repos/$repo/compare/${sha}...${live}" 'type == "object" and (.status | type) == "string"'); then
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
PROD_RUNTIME_SCOPE_RE='^(app/(src|worker|shared|public|scripts)/|app/(index\.html|package\.json|package-lock\.json|vite\.config\.ts|wrangler\.jsonc|tsconfig[^/]*\.json)$|lift/|ci/|inputs/|tools/(installer-.*|place-plugin-dlls)\.mjs$|tools/(external-inputs|plugin-layout)/|tools/harness-v2/((run-engine-|extract-).*|run-tier0)\.sh$|\.github/workflows/(engine-build|app-ci)\.yml$|\.github/actions/(setup-engine-[^/]+|setup-external-extra|deploy-worker|setup-r2)/action\.yml$)'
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

# Check whether any commit strictly ahead ($sha..$live) already completed a successful production deploy job.
max_run_pages=3
for wf in engine-build.yml app-ci.yml; do
  page=1
  while [ "$page" -le "$max_run_pages" ]; do
    if ! runs_json=$(gh_api_json "repos/$repo/actions/workflows/${wf}/runs?branch=main&event=push&per_page=100&page=${page}" 'type == "object" and (.workflow_runs | type) == "array"'); then
      echo "::error::verify-deploy-head: failed to list main-push runs for $wf on $repo (fail-closed; in prod runtime scope: $sample)" >&2
      exit 1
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
        if ! jobs_json=$(gh_api_json "repos/$repo/actions/runs/${run_id}/jobs?per_page=100" 'type == "object" and (.jobs | type) == "array" and ((.total_count == null) or ((.total_count | type) == "number" and .total_count <= (.jobs | length)))'); then
          echo "::error::verify-deploy-head: failed to inspect jobs for $wf run $run_id on $repo (fail-closed; in prod runtime scope: $sample)" >&2
          exit 1
        fi
        deployed_job=$(jq -r '
          [.jobs[]
            | select(
                (.name | type) == "string"
                and (
                  .name == "Deploy Production Engine Bundle + Worker"
                  or .name == "Deploy Production Worker (app-only, skips 600 MB R2 upload)"
                  or (.name | startswith("Deploy Production "))
                )
                and .status == "completed"
                and .conclusion == "success"
              )
            | .name
          ][0] // ""
        ' <<<"$jobs_json")
        if [ -n "$deployed_job" ]; then
          echo "::error::verify-deploy-head: refusing stale production deploy (GITHUB_SHA=$sha superseded by already-deployed commit $run_sha via $wf run $run_id job '$deployed_job'; in prod runtime scope: $sample)" >&2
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

echo "verify-deploy-head: allowing deploy for GITHUB_SHA=$sha (live origin/main=$live is $total_commits commit(s) ahead in prod runtime scope [$sample], but no newer commit has completed a production deploy yet)"
