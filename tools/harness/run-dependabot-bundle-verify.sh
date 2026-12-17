#!/usr/bin/env bash
# tools/harness/run-dependabot-bundle-verify.sh
# Fail-closed pre-validation of untrusted Dependabot bundle/app artifacts before verify-engine-bundle.sh.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
for _dep_env_var in $(compgen -e | grep -E '^(ACTIONS|AWS|R2|RUNS_ON_S3|CLOUDFLARE|GH_APP|GH_REVIEW_APP|OPENCODE)_' || true); do
  unset "$_dep_env_var"
done
unset GH_TOKEN GITHUB_TOKEN GITHUB_ENV GITHUB_PATH APP_PRIVATE_KEY _dep_env_var

for d in lift/out-app/bundle app/dist; do
  [ -d "$d" ] && [ ! -L "$d" ] || { echo "run-dependabot-bundle-verify: invalid directory $d" >&2; exit 1; }
done
bad_entries=$(find lift/out-app/bundle app/dist ! -type f ! -type d)
if [ -n "$bad_entries" ]; then
  echo "run-dependabot-bundle-verify: non-regular entry rejected in untrusted artifact" >&2
  exit 1
fi

exec bash "$script_dir/verify-engine-bundle.sh"
