#!/usr/bin/env bash
# setup-external-extra: extract each external-extra group declared in ci/external-extra.tsv whose cache missed,
# using extract-external-extra.sh from the trusted ref (origin/main on pull_request, else HEAD) with data files
# chosen exactly as in extra-keys.sh (L-133b).
# env: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY (R2_ARTIFACT), HIT_<GROUP_UPPER> (true|false) per declared group
set -euo pipefail
action_dir=$(cd "$(dirname "$0")" && pwd)
tm="$RUNNER_TEMP/trusted-main-ext"
trap 'bash tools/harness/setup-trusted-ref.sh cleanup "$tm"' EXIT
bash tools/harness/setup-trusted-ref.sh create "$tm" >/dev/null
data_dir="$tm"
if [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ] \
  && mode=$(env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY \
    node "$tm/tools/harness/external-extra-mode.mjs") && [ "$mode" = "use_head=true" ]; then
  data_dir="$PWD"
fi
manifest="$data_dir/ci/external-extra.tsv"
manifest_groups=$(bash "$action_dir/manifest-groups.sh" "$manifest")
[ -n "$manifest_groups" ] || { echo "setup-external-extra: no valid group rows in manifest" >&2; exit 1; }
mapfile -t groups <<< "$manifest_groups"
for g in "${groups[@]}"; do
  hit_var="HIT_$(printf '%s' "$g" | LC_ALL=C tr 'a-z-' 'A-Z_')"
  [ "${!hit_var:-}" = "true" ] || bash "$tm/tools/harness/extract-external-extra.sh" "$g" lift/out-app/external-extra \
    "$manifest" "$data_dir/ci/artifacts.lock"
done
