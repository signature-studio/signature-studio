#!/usr/bin/env bash
# tools/harness/extract-external-extra.sh GROUP [OUT_ROOT] [MANIFEST] [LOCK]
# tools/harness/extract-external-extra.sh --keys [MANIFEST] [LOCK] [SCRIPT]
# Fetches one group (small | massive-xl | kilohearts | bundles | softube) of external plugin installers
# with fail-closed ci/artifacts.lock verification (size + SHA-256 + ETag).
set -euo pipefail

if [ "${1:-}" = "--keys" ]; then
  manifest=${2:-ci/external-extra.tsv}
  lock_file=${3:-ci/artifacts.lock}
  script_file=${4:-$0}
  [ -s "$manifest" ] || { echo "extract-external-extra: missing or empty manifest $manifest" >&2; exit 1; }
  [ -f "$lock_file" ] || { echo "extract-external-extra: missing lock $lock_file" >&2; exit 1; }
  [ -f "$script_file" ] || { echo "extract-external-extra: missing script $script_file" >&2; exit 1; }
  script_sha=$(sha256sum "$script_file" | cut -d' ' -f1)
  for g in small massive-xl kilohearts bundles softube; do
    rows=$(awk -F'\t' -v grp="$g" -v mf="$manifest" '
      { sub(/\r$/, "") }
      FILENAME == mf {
        if ($0 == "" || /^#/) next
        if (NF != 5 || $5 == "") { err = 1; exit 1 }
        if ($2 !~ /^(small|massive-xl|kilohearts|bundles|softube)$/) { err = 1; exit 1 }
        if ($1 !~ /^[a-z0-9][a-z0-9-]*$/ || ($1 in seen_slug)) { err = 1; exit 1 }
        seen_slug[$1] = 1
        if ($3 !~ /^installers\// || index($3, "..") > 0 || substr($3, length($3), 1) == "/") { err = 1; exit 1 }
        if ($4 !~ /^[1-9][0-9]*$/) { err = 1; exit 1 }
        if ($2 != grp) next
        base = $3
        sub(/^.*\//, "", base)
        if (base == "" || base == "." || base == ".." || (base in seen_base)) { err = 1; exit 1 }
        seen_base[base] = 1
        if ($3 in want) { err = 1; exit 1 }
        want[$3] = $1 "\t" $2 "\t" $3 "\t" $4 "\t" $5
        want_size[$3] = $4
        next
      }
      !/^#/ && ($1 in want) {
        if (NF < 4 || $2 != want_size[$1] || length($3) != 64 || $3 !~ /^[0-9a-f]+$/ || $4 == "") { err = 1; exit 1 }
        if ($1 in locked) { err = 1; exit 1 }
        locked[$1] = $3 "\t" $4
      }
      END {
        if (err) exit 1
        n = 0
        for (k in want) {
          if (!(k in locked)) exit 1
          print want[k] "\t" locked[k]
          n++
        }
        exit (n == 0)
      }
    ' "$manifest" "$lock_file" | LC_ALL=C sort) || {
      echo "extract-external-extra: missing or malformed entry for group '$g'" >&2
      exit 1
    }
    out_key=${g//-/_}
    printf '%s=%s\n' "$out_key" "$(printf 'script\t%s\n%s\n' "$script_sha" "$rows" | sha256sum | cut -d' ' -f1)"
  done
  exit 0
fi

group=${1:?group required (small | massive-xl | kilohearts | bundles | softube)}
out_root=${2:-lift/out-app/external-extra}
manifest=${3:-ci/external-extra.tsv}
lock_file=${4:-ci/artifacts.lock}
bucket="signature-studio-artifacts"

case "$group" in
  small|massive-xl|kilohearts|bundles|softube) ;;
  *) echo "extract-external-extra: invalid group '$group'" >&2; exit 2 ;;
esac

if [ -z "${AWS_ACCESS_KEY_ID:-}" ] || [ -z "${AWS_SECRET_ACCESS_KEY:-}" ]; then
  echo "extract-external-extra: R2_ARTIFACT credentials unavailable" >&2
  exit 1
fi
[ -f "$manifest" ] || { echo "extract-external-extra: missing manifest $manifest" >&2; exit 1; }
[ -f "$lock_file" ] || { echo "extract-external-extra: missing lock $lock_file" >&2; exit 1; }

group_dir="$out_root/$group"
max_object_bytes=4294967296
ok_exit=0
cleanup_group_dir() { [ "$ok_exit" -eq 1 ] || rm -rf "$group_dir"; }
trap cleanup_group_dir EXIT
rm -rf "$group_dir"
mkdir -p "$group_dir"

declare -A seen_base=()
matched=0
failed=0
while IFS=$'\t' read -r slug row_group key expected_size desc extra; do
  desc=${desc%$'\r'}
  extra=${extra%$'\r'}
  [ -n "${slug:-}" ] || continue
  case "$slug" in \#*) continue ;; esac
  [ "$row_group" = "$group" ] || continue

  if [ -n "${extra:-}" ] || [ -z "${desc:-}" ]; then
    echo "extract-external-extra: malformed manifest row for '$slug'" >&2
    exit 1
  fi
  [[ "$slug" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "extract-external-extra: invalid slug '$slug'" >&2; exit 1; }
  [[ "$key" == installers/* ]] && [[ "$key" != *".."* ]] && [[ "$key" != /* ]] && [[ "$key" != */ ]] || { echo "extract-external-extra: invalid key '$key'" >&2; exit 1; }
  [[ "$expected_size" =~ ^[1-9][0-9]*$ ]] || { echo "extract-external-extra: invalid size '$expected_size'" >&2; exit 1; }

  base=${key##*/}
  [ -n "$base" ] && [ "$base" != "." ] && [ "$base" != ".." ] && [ -z "${seen_base[$base]:-}" ] || { echo "extract-external-extra: bad/dup basename '$base'" >&2; exit 1; }
  seen_base[$base]=1

  lock_row=$(awk -F'\t' -v k="$key" '{ sub(/\r$/, "") } !/^#/ && NF >= 4 && $1 == k { print $2 "\t" $3 "\t" $4; exit }' "$lock_file")
  [ -n "$lock_row" ] || { echo "extract-external-extra: missing lock entry for $slug ($key)" >&2; exit 1; }
  IFS=$'\t' read -r lock_size lock_sha256 lock_etag <<<"$lock_row"
  [[ "$lock_size" =~ ^[1-9][0-9]*$ ]] && [[ "$lock_sha256" =~ ^[0-9a-f]{64}$ ]] && [ -n "$lock_etag" ] && [ "$lock_size" = "$expected_size" ] || {
    echo "extract-external-extra: malformed or mismatched lock entry for $slug" >&2
    exit 1
  }

  head_json=$(aws s3api head-object --bucket "$bucket" --key "$key" --output json)
  remote_size=$(jq -er '.ContentLength' <<<"$head_json")
  remote_etag=$(jq -er '.ETag | gsub("\""; "")' <<<"$head_json")
  meta_sha256=$(jq -r '.Metadata.sha256 // .Metadata["sha-256"] // ""' <<<"$head_json" | tr 'A-F' 'a-f')

  [[ "$remote_size" =~ ^[1-9][0-9]*$ ]] && [ "$remote_size" -le "$max_object_bytes" ] && [[ "$remote_etag" =~ ^[0-9A-Za-z._-]+$ ]] || {
    echo "extract-external-extra: invalid remote metadata for $slug" >&2
    exit 1
  }
  [ -z "$meta_sha256" ] || [[ "$meta_sha256" =~ ^[0-9a-f]{64}$ ]] || { echo "extract-external-extra: invalid metadata sha256 for $slug" >&2; exit 1; }

  dst="$group_dir/$base"
  aws s3 cp --only-show-errors "s3://$bucket/$key" "$dst"
  local_size=$(stat -c %s "$dst")
  [ "$local_size" = "$remote_size" ] || { rm -f "$dst"; echo "extract-external-extra: downloaded size mismatch for $slug" >&2; exit 1; }

  computed_sha256=$(sha256sum "$dst" | awk '{print $1}')
  if [ -n "$meta_sha256" ] && [ "$computed_sha256" != "$meta_sha256" ]; then
    rm -f "$dst"
    echo "extract-external-extra: metadata sha256 mismatch for $slug" >&2
    exit 1
  fi
  if [ "$remote_size" != "$expected_size" ] || [ "$remote_etag" != "$lock_etag" ] || [ "$computed_sha256" != "$lock_sha256" ]; then
    rm -f "$dst"
    echo "extract-external-extra: lock mismatch for $slug ($key)" >&2
    failed=1
    continue
  fi
  [ "$failed" -eq 0 ] || { rm -f "$dst"; continue; }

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

[ "$failed" -eq 0 ] && [ "$matched" -gt 0 ] || { rm -rf "$group_dir"; exit 1; }
ok_exit=1
echo "extract-external-extra: group '$group' ready ($matched installer(s))"
