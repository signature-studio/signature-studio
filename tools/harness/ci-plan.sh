#!/usr/bin/env bash
# tools/harness/ci-plan.sh
# Decides how ci.yml runs Tier-1 E2E / Perf Gate / deploys for this event (single source for the
# mode-dependent inputs that V2 duplicated across app-ci.yml and engine-build.yml).
# Env (all strings, empty when the upstream job did not run):
#   EVENT            github.event_name
#   DEPENDABOT_PR    `true` when a pull_request was opened by / actor is dependabot[bot]
#   T0_RESULT T0_OK T0_ENGINE T0_APP T0_SHA   Tier-0 job result + outputs
#   BUILD_RESULT BUILD_BUNDLE_HIT ENGINE_KEY  Build Engine & Bundle result + cache hit + bundle cache key
#   VERIFY_DEP_RESULT DEP_HEAD_SHA            Dependabot engine verification result + resolved head
#   GITHUB_SHA GITHUB_RUN_ID
# Outputs (stdout + $GITHUB_OUTPUT): mode=engine|app|none, ref, bundle_key, app_dist, sha, skip_tier1=true|false
set -euo pipefail
: "${EVENT:?EVENT required}" "${GITHUB_SHA:?GITHUB_SHA required}" "${GITHUB_RUN_ID:?GITHUB_RUN_ID required}"

mode=none ref="" bundle_key="" app_dist="" sha="" skip_tier1=false
if [ "${BUILD_RESULT:-}" = "success" ]; then
  mode=engine bundle_key=${ENGINE_KEY:?ENGINE_KEY required when Build Engine succeeded}
  sha=$GITHUB_SHA app_dist="app-dist-engine-$GITHUB_SHA"
  # push: main only receives commits that just passed merge_group (Ruleset #28476868); when the exact
  # merge_group engine bundle hit cache and Tier-0 succeeded, deploy directly instead of re-running E2E/Perf.
  if [ "$EVENT" = "push" ] && [ "${BUILD_BUNDLE_HIT:-}" = "true" ] && [ "${T0_RESULT:-}" = "success" ]; then
    skip_tier1=true
  fi
elif [ "${VERIFY_DEP_RESULT:-}" = "success" ] && { [ "$EVENT" = "issue_comment" ] || [ "$EVENT" = "merge_group" ]; }; then
  sha=${DEP_HEAD_SHA:-$GITHUB_SHA}
  mode=engine ref=main bundle_key="dependabot-bundle-$sha-$GITHUB_RUN_ID" app_dist="app-dist-engine-$sha"
elif [ "${T0_RESULT:-}" = "success" ] && [ "${T0_ENGINE:-}" != "true" ] && [ "${T0_APP:-}" = "true" ] &&
  { [ "$EVENT" != "issue_comment" ] || [ "${T0_OK:-}" = "true" ]; } &&
  { [ "$EVENT" != "pull_request" ] || [ "${DEPENDABOT_PR:-}" != "true" ]; }; then
  sha=${T0_SHA:?T0_SHA required in app mode}
  mode=app app_dist="app-dist-$sha"
  if [ "$EVENT" = "issue_comment" ] || [ "${T0_OK:-}" = "dependabot" ]; then ref=main; fi
  if [ "$EVENT" = "push" ]; then
    skip_tier1=true
  fi
fi
[ "$mode" = "none" ] || [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "ci-plan: invalid sha '$sha'" >&2; exit 1; }

out=$(printf 'mode=%s\nref=%s\nbundle_key=%s\napp_dist=%s\nsha=%s\nskip_tier1=%s\n' "$mode" "$ref" "$bundle_key" "$app_dist" "$sha" "$skip_tier1")
printf '%s\n' "$out"
if [ -n "${GITHUB_OUTPUT:-}" ]; then printf '%s\n' "$out" >> "$GITHUB_OUTPUT"; fi
