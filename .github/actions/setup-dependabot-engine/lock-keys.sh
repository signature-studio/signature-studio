#!/usr/bin/env bash
# setup-dependabot-engine: resolve the trusted ref (origin/main on pull_request & merge_group, else HEAD), emit asset lock keys
# from it, and pin its SHA plus the SHA-256 digests of the trusted lock/harness files consumed by later steps.
# outputs ($GITHUB_OUTPUT): run-engine-assets.sh --keys outputs, sha, lock_sha, ext_sha, assets_sha, res_sha, place_sha
set -euo pipefail
tm="$RUNNER_TEMP/trusted-main-dep-keys"
trap 'bash tools/harness/setup-trusted-ref.sh cleanup "$tm"' EXIT
sha=$(bash tools/harness/setup-trusted-ref.sh create "$tm")
bash "$tm/tools/harness/run-engine-assets.sh" --keys "$tm/ci/artifacts.lock" "$tm/ci/external-installers.txt" \
  ci/plugin-builtin-prefixes.txt lift/plugins >> "$GITHUB_OUTPUT"
l=$(sha256sum "$tm/ci/artifacts.lock" | cut -d' ' -f1)
e=$(sha256sum "$tm/ci/external-installers.txt" | cut -d' ' -f1)
a=$(sha256sum "$tm/tools/harness/run-engine-assets.sh" | cut -d' ' -f1)
r=$(sha256sum "$tm/tools/harness/extract-resources.sh" | cut -d' ' -f1)
p=$(sha256sum "$tm/tools/place-plugin-dlls.mjs" | cut -d' ' -f1)
printf 'sha=%s\nlock_sha=%s\next_sha=%s\nassets_sha=%s\nres_sha=%s\nplace_sha=%s\n' "$sha" "$l" "$e" "$a" "$r" "$p" >> "$GITHUB_OUTPUT"
