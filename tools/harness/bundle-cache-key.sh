#!/usr/bin/env bash
# tools/harness/bundle-cache-key.sh [--prefix PREFIX] [--root DIR] [--github-output KEY_NAME]
# Single-source deterministic engine-bundle cache key generator (HRN-14).
# Replaces duplicated hashFiles(...) expressions across workflows and Composite Actions.
set -euo pipefail

prefix="engine-bundle-"
root="."
gh_output_key=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --prefix)
      prefix=${2:?--prefix requires a value}
      shift 2
      ;;
    --pr)
      prefix="engine-bundle-pr-"
      shift
      ;;
    --root)
      root=${2:?--root requires a value}
      shift 2
      ;;
    --github-output)
      gh_output_key=${2:?--github-output requires a key name}
      shift 2
      ;;
    *)
      echo "usage: bundle-cache-key.sh [--prefix PREFIX | --pr] [--root DIR] [--github-output KEY_NAME]" >&2
      exit 2
      ;;
  esac
done

[ -d "$root" ] || { echo "bundle-cache-key: root directory not found: $root" >&2; exit 1; }

list_input_files() {
  local base=$1
  (
    cd "$base"
    for dir in lift ci inputs app/scripts app/src/bundle tools/external-inputs tools/plugin-layout; do
      [ -d "$dir" ] || continue
      find "$dir" \
        \( -path 'lift/target' -o -path 'lift/out-app' -o -name node_modules -o -name .git \) -prune \
        -o -type f -print
    done
    shopt -s nullglob
    for f in \
      tools/installer-*.mjs \
      tools/place-plugin-dlls.mjs \
      .github/workflows/ci.yml \
      .github/workflows/app-ci.yml \
      .github/workflows/engine-build.yml \
      .github/actions/setup-engine-*/action.yml \
      tools/harness/run-engine-*.sh \
      tools/harness/extract-*.sh \
      tools/harness/bundle-cache-key.sh \
      tools/harness/verify-engine-bundle.sh; do
      [ -f "$f" ] && printf '%s\n' "$f"
    done
  ) | LC_ALL=C sort -u
}

mapfile -t files < <(list_input_files "$root")
if [ "${#files[@]}" -eq 0 ]; then
  echo "bundle-cache-key: no engine-bundle input files found under $root" >&2
  exit 1
fi

digest=$(
  cd "$root"
  for f in "${files[@]}"; do
    fsha=$(sha256sum "$f" | awk '{print $1}')
    printf '%s  %s\n' "$fsha" "$f"
  done | sha256sum | awk '{print $1}'
)

key="${prefix}${digest}"
if [ -n "$gh_output_key" ]; then
  : "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required with --github-output}"
  printf '%s=%s\n' "$gh_output_key" "$key" >> "$GITHUB_OUTPUT"
fi
printf '%s\n' "$key"
