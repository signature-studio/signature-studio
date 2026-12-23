#!/usr/bin/env bash
# setup-external-extra: compute external-extra group cache keys with extract-external-extra.sh from the trusted ref
# (origin/main on pull_request/merge_group, else HEAD). Data files (ci/external-extra.tsv, ci/artifacts.lock) come from
# the trusted ref, except L-133b trusted-operator data-only pull_request mode (external-extra-mode.mjs => use_head=true)
# which reads them from HEAD. When RETAIN_NEEDED=true, also resolves groups referenced by lift/plugins/*/plugin.tsv.
# outputs ($GITHUB_OUTPUT): per-group key digests, groups (comma-separated manifest groups),
#   need_<group> for each declared group in ci/external-extra.tsv, and need_any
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
manifest="$data_dir/ci/external-extra.tsv"
manifest_groups=$(bash "$action_dir/manifest-groups.sh" "$manifest")
[ -n "$manifest_groups" ] || { echo "setup-external-extra: no valid group rows in manifest" >&2; exit 1; }
mapfile -t groups <<< "$manifest_groups"
bash "$tm/tools/harness/extract-external-extra.sh" --keys "$manifest" "$data_dir/ci/artifacts.lock" \
  "$tm/tools/harness/extract-external-extra.sh" >> "$GITHUB_OUTPUT"
(
  IFS=,
  printf 'groups=%s\n' "${groups[*]}"
) >> "$GITHUB_OUTPUT"
if [ "${RETAIN_NEEDED:-false}" = "true" ]; then
  bash "$action_dir/needed-groups.sh" "$manifest" "inputs/external-plugins.tsv" "lift/plugins" >> "$GITHUB_OUTPUT"
else
  for g in "${groups[@]}"; do
    printf 'need_%s=false\n' "${g//-/_}" >> "$GITHUB_OUTPUT"
  done
  printf 'need_any=false\n' >> "$GITHUB_OUTPUT"
fi
