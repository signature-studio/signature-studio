#!/usr/bin/env bash
# tools/harness-v2/extract-external-extra.sh GROUP [OUT_ROOT] [MANIFEST] [LOCK]
# Fetches one group (small | massive-xl | kilohearts) of additional external plugin installers from
# s3://signature-studio-artifacts/ using R2_ARTIFACT credentials (engine-build.yml only; NEVER worker),
# enforces fail-closed ci/artifacts.lock verification (size + SHA-256 + ETag) on every installer, and
# writes <OUT_ROOT>/<GROUP>/<slug>.meta.txt alongside each installer for read-only caching.
set -euo pipefail

group=${1:?group required (small | massive-xl | kilohearts)}
out_root=${2:-lift/out-app/external-extra}
manifest=${3:-ci/external-extra.tsv}
lock_file=${4:-ci/artifacts.lock}
bucket="signature-studio-artifacts"

case "$group" in
  small|massive-xl|kilohearts) ;;
  *)
    echo "extract-external-extra: invalid group '$group' (expected small | massive-xl | kilohearts)" >&2
    exit 2
    ;;
esac

if [ -z "${AWS_ACCESS_KEY_ID:-}" ] || [ -z "${AWS_SECRET_ACCESS_KEY:-}" ]; then
  echo "extract-external-extra: R2_ARTIFACT credentials unavailable (warm pull_request caches required on merge_group)" >&2
  exit 1
fi

[ -f "$manifest" ] || { echo "extract-external-extra: missing manifest $manifest" >&2; exit 1; }
[ -f "$lock_file" ] || { echo "extract-external-extra: missing lock $lock_file" >&2; exit 1; }

group_dir="$out_root/$group"
rm -rf "$group_dir"
mkdir -p "$group_dir"

matched=0
while IFS=$'\t' read -r slug row_group key expected_size desc extra; do
  [ -n "${slug:-}" ] || continue
  case "$slug" in \#*) continue ;; esac
  [ "$row_group" = "$group" ] || continue

  if [ -n "${extra:-}" ] || [ -z "${desc:-}" ]; then
    echo "extract-external-extra: malformed manifest row for slug '$slug' (expected 5 TAB-separated fields)" >&2
    exit 1
  fi
  [[ "$slug" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "extract-external-extra: invalid slug '$slug'" >&2; exit 1; }
  [[ "$key" == installers/* ]] && [[ "$key" != *".."* ]] && [[ "$key" != /* ]] || { echo "extract-external-extra: invalid R2 key '$key'" >&2; exit 1; }
  [[ "$expected_size" =~ ^[1-9][0-9]*$ ]] || { echo "extract-external-extra: invalid size '$expected_size' for '$slug'" >&2; exit 1; }

  base=${key##*/}
  [ -n "$base" ] && [ "$base" != "." ] && [ "$base" != ".." ] || { echo "extract-external-extra: invalid basename for '$key'" >&2; exit 1; }

  lock_row=$(awk -F'\t' -v k="$key" '!/^#/ && NF >= 4 && $1 == k { print $2 "\t" $3 "\t" $4; exit }' "$lock_file")
  if [ -z "$lock_row" ]; then
    echo "extract-external-extra: missing ci/artifacts.lock entry for $slug ($key); refusing unverified object" >&2
    exit 1
  fi
  IFS=$'\t' read -r lock_size lock_sha256 lock_etag <<<"$lock_row"
  [[ "$lock_size" =~ ^[1-9][0-9]*$ ]] && [[ "$lock_sha256" =~ ^[0-9a-f]{64}$ ]] && [ -n "$lock_etag" ] || {
    echo "extract-external-extra: malformed ci/artifacts.lock entry for $slug ($key)" >&2
    exit 1
  }
  if [ "$lock_size" != "$expected_size" ]; then
    echo "extract-external-extra: ci/artifacts.lock size mismatch for $slug ($key): lock=$lock_size manifest=$expected_size" >&2
    exit 1
  fi

  head_json=$(aws s3api head-object --bucket "$bucket" --key "$key" --output json)
  remote_size=$(jq -er '.ContentLength' <<<"$head_json")
  remote_etag=$(jq -er '.ETag | gsub("\""; "")' <<<"$head_json")
  meta_sha256=$(jq -r '.Metadata.sha256 // .Metadata["sha-256"] // ""' <<<"$head_json" | tr 'A-F' 'a-f')

  if [ "$remote_size" != "$expected_size" ]; then
    echo "extract-external-extra: size mismatch for $slug ($key): remote=$remote_size expected=$expected_size" >&2
    exit 1
  fi
  if [ "$remote_etag" != "$lock_etag" ]; then
    echo "extract-external-extra: ci/artifacts.lock ETag mismatch for $slug ($key)" >&2
    exit 1
  fi

  dst="$group_dir/$base"
  aws s3 cp --only-show-errors "s3://$bucket/$key" "$dst"
  local_size=$(stat -c %s "$dst")
  if [ "$local_size" != "$expected_size" ]; then
    echo "extract-external-extra: downloaded size mismatch for $slug: local=$local_size expected=$expected_size" >&2
    exit 1
  fi

  computed_sha256=$(sha256sum "$dst" | awk '{print $1}')
  if [ "$computed_sha256" != "$lock_sha256" ]; then
    echo "extract-external-extra: ci/artifacts.lock sha256 mismatch for $slug ($key): computed=$computed_sha256 lock=$lock_sha256" >&2
    exit 1
  fi
  if [ -n "$meta_sha256" ] && [ "$computed_sha256" != "$meta_sha256" ]; then
    echo "extract-external-extra: R2 custom metadata sha256 mismatch for $slug: computed=$computed_sha256 metadata=$meta_sha256" >&2
    exit 1
  fi

  cat > "$group_dir/$slug.meta.txt" <<EOF
slug: $slug
group: $group
key: $key
file: $base
size: $expected_size
etag: $remote_etag
sha256: $computed_sha256
lock-verified: true
description: $desc
EOF

  echo "extract-external-extra: verified $slug ($expected_size B, sha256=$computed_sha256)"
  matched=$((matched + 1))
done < "$manifest"

if [ "$matched" -eq 0 ]; then
  echo "extract-external-extra: no manifest entries matched group '$group' in $manifest" >&2
  exit 1
fi
echo "extract-external-extra: group '$group' ready ($matched installer(s))"
