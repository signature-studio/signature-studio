#!/usr/bin/env bash
# setup-external-extra: extract each external-extra group whose cache missed, using extract-external-extra.sh from the trusted
# ref (origin/main on pull_request, else HEAD) with data files chosen exactly as in extra-keys.sh (L-133b).
# env: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY (R2_ARTIFACT), HIT_SMALL, HIT_MASSIVE_XL, HIT_KILOHEARTS, HIT_BUNDLES, HIT_SOFTUBE
set -euo pipefail
tm="$RUNNER_TEMP/trusted-main-ext"
trap 'bash tools/harness/setup-trusted-ref.sh cleanup "$tm"' EXIT
bash tools/harness/setup-trusted-ref.sh create "$tm" >/dev/null
data_dir="$tm"
if [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ] \
  && mode=$(env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY \
    node "$tm/tools/harness/external-extra-mode.mjs") && [ "$mode" = "use_head=true" ]; then
  data_dir="$PWD"
fi
for p in "small:${HIT_SMALL:-}" "massive-xl:${HIT_MASSIVE_XL:-}" "kilohearts:${HIT_KILOHEARTS:-}" "bundles:${HIT_BUNDLES:-}" "softube:${HIT_SOFTUBE:-}"; do
  [ "${p#*:}" = "true" ] || bash "$tm/tools/harness/extract-external-extra.sh" "${p%%:*}" lift/out-app/external-extra \
    "$data_dir/ci/external-extra.tsv" "$data_dir/ci/artifacts.lock"
done
