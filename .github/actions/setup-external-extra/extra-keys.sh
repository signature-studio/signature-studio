#!/usr/bin/env bash
# setup-external-extra: compute external-extra group cache keys with extract-external-extra.sh from the trusted ref
# (origin/main on pull_request/merge_group, else HEAD). Data files (ci/external-extra.tsv, ci/artifacts.lock) come from
# the trusted ref, except L-133b trusted-operator data-only pull_request mode (external-extra-mode.mjs => use_head=true)
# which reads them from HEAD. When RETAIN_NEEDED=true, also resolves groups referenced by lift/plugins/*/plugin.tsv.
# outputs ($GITHUB_OUTPUT): small, massive_xl, kilohearts, bundles, softube,
#   need_small, need_massive_xl, need_kilohearts, need_bundles, need_softube, need_any
set -euo pipefail
action_dir=$(cd "$(dirname "$0")" && pwd)
tm="$RUNNER_TEMP/trusted-main-ext-keys"
trap 'bash tools/harness/setup-trusted-ref.sh cleanup "$tm"' EXIT
bash tools/harness/setup-trusted-ref.sh create "$tm" >/dev/null
data_dir="$tm"
if [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ] \
  && mode=$(env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY \
    node "$tm/tools/harness/external-extra-mode.mjs") && [ "$mode" = "use_head=true" ]; then
  data_dir="$PWD"
fi
bash "$tm/tools/harness/extract-external-extra.sh" --keys "$data_dir/ci/external-extra.tsv" "$data_dir/ci/artifacts.lock" \
  "$tm/tools/harness/extract-external-extra.sh" >> "$GITHUB_OUTPUT"
if [ "${RETAIN_NEEDED:-false}" = "true" ]; then
  bash "$action_dir/needed-groups.sh" "$data_dir/ci/external-extra.tsv" "inputs/external-plugins.tsv" "lift/plugins" >> "$GITHUB_OUTPUT"
else
  printf 'need_small=false\nneed_massive_xl=false\nneed_kilohearts=false\nneed_bundles=false\nneed_softube=false\nneed_any=false\n' >> "$GITHUB_OUTPUT"
fi
