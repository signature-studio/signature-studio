#!/usr/bin/env bash
# tools/harness/extract-external-extra.sh GROUP [OUT_ROOT] [MANIFEST] [LOCK]
# tools/harness/extract-external-extra.sh --keys [MANIFEST] [LOCK] [SCRIPT]
# Fetches one group declared in ci/external-extra.tsv of additional external plugin
# installers from s3://signature-studio-artifacts/ using R2_ARTIFACT credentials (engine-build / ci only;
# NEVER worker), enforces fail-closed ci/artifacts.lock verification (size + SHA-256 + ETag) on every
# installer (L-133c), and writes <OUT_ROOT>/<GROUP>/<slug>.meta.txt alongside each installer.
# With --keys, emits per-group SHA-256 digests scoped strictly to each group's manifest/lock rows + script.
set -euo pipefail

list_manifest_groups() {
  local mf=$1
  [ -f "$mf" ] && [ ! -L "$mf" ] || {
    echo "extract-external-extra: missing or symlinked manifest $mf" >&2
    return 1
  }
  awk -F'\t' '
    { sub(/\r$/, "") }
    $0 == "" || /^#/ { next }
    {
      if (NF != 5 || $5 == "") { err = 1; exit 1 }
      if ($1 !~ /^[a-z0-9][a-z0-9-]*$/ || ($1 in seen_slug)) { err = 1; exit 1 }
      seen_slug[$1] = 1
      g = $2
      if (g !~ /^[a-z0-9][a-z0-9-]*$/ || g == "any") { err = 1; exit 1 }
      if ($3 !~ /^installers\// || index($3, "..") > 0 || substr($3, length($3), 1) == "/") { err = 1; exit 1 }
      base = $3
      sub(/^.*\//, "", base)
      if (base == "" || base == "." || base == ".." || (base in seen_base)) { err = 1; exit 1 }
      seen_base[base] = 1
      if ($4 !~ /^[1-9][0-9]*$/) { err = 1; exit 1 }
      norm = g
      gsub(/-/, "_", norm)
      if ((norm in norm_owner) && norm_owner[norm] != g) { err = 1; exit 1 }
      norm_owner[norm] = g
      if (!(g in seen_group)) {
        seen_group[g] = 1
        order[++count] = g
      }
    }
    END {
      if (err || count == 0) exit 1
      for (i = 1; i <= count; i++) print order[i]
    }
  ' "$mf"
}

if [ "${1:-}" = "--keys" ]; then
  manifest=${2:-ci/external-extra.tsv}
  lock_file=${3:-ci/artifacts.lock}
  script_file=${4:-$0}
  [ -s "$manifest" ] && [ ! -L "$manifest" ] || { echo "extract-external-extra: missing or empty manifest $manifest" >&2; exit 1; }
  [ -f "$lock_file" ] && [ ! -L "$lock_file" ] || { echo "extract-external-extra: missing lock $lock_file" >&2; exit 1; }
  [ -f "$script_file" ] && [ ! -L "$script_file" ] || { echo "extract-external-extra: missing script $script_file" >&2; exit 1; }
  manifest_groups=$(list_manifest_groups "$manifest") || {
    echo "extract-external-extra: malformed or empty manifest $manifest" >&2
    exit 1
  }
  mapfile -t groups <<< "$manifest_groups"
  script_sha=$(sha256sum "$script_file" | cut -d' ' -f1)
  for g in "${groups[@]}"; do
    rows=$(awk -F'\t' -v grp="$g" -v mf="$manifest" '
      { sub(/\r$/, "") }
      FILENAME == mf {
        if ($0 == "" || /^#/) next
        if (NF != 5 || $5 == "") { err = 1; exit 1 }
        if ($2 !~ /^[a-z0-9][a-z0-9-]*$/ || $2 == "any") { err = 1; exit 1 }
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
      echo "extract-external-extra: missing or malformed entry for group '$g' in $manifest / $lock_file" >&2
      exit 1
    }
    out_key=${g//-/_}
    printf '%s=%s\n' "$out_key" "$(printf 'script\t%s\n%s\n' "$script_sha" "$rows" | sha256sum | cut -d' ' -f1)"
  done
  exit 0
fi

group=${1:?group required (declared in ci/external-extra.tsv)}
out_root=${2:-lift/out-app/external-extra}
manifest=${3:-ci/external-extra.tsv}
lock_file=${4:-ci/artifacts.lock}
bucket="signature-studio-artifacts"

if ! [[ "$group" =~ ^[a-z0-9][a-z0-9-]*$ ]] || [ "$group" = "any" ]; then
  echo "extract-external-extra: invalid group '$group' (expected lowercase group identifier from $manifest)" >&2
  exit 2
fi

if [ -z "${AWS_ACCESS_KEY_ID:-}" ] || [ -z "${AWS_SECRET_ACCESS_KEY:-}" ]; then
  echo "extract-external-extra: R2_ARTIFACT credentials unavailable (warm pull_request caches required on merge_group)" >&2
  exit 1
fi

[ -f "$manifest" ] && [ ! -L "$manifest" ] || { echo "extract-external-extra: missing or symlinked manifest $manifest" >&2; exit 1; }
[ -f "$lock_file" ] && [ ! -L "$lock_file" ] || { echo "extract-external-extra: missing or symlinked lock $lock_file" >&2; exit 1; }

manifest_groups=$(list_manifest_groups "$manifest") || {
  echo "extract-external-extra: malformed or empty manifest $manifest" >&2
  exit 1
}
group_declared=0
while IFS= read -r declared_g; do
  if [ "$declared_g" = "$group" ]; then
    group_declared=1
    break
  fi
done <<< "$manifest_groups"
if [ "$group_declared" -ne 1 ]; then
  echo "extract-external-extra: undeclared group '$group' (not present in $manifest)" >&2
  exit 2
fi

group_dir="$out_root/$group"
max_object_bytes=4294967296
ok_exit=0
cleanup_group_dir() {
  if [ "$ok_exit" -ne 1 ]; then
    rm -rf "$group_dir"
  fi
}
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
    echo "extract-external-extra: malformed manifest row for slug '$slug' (expected 5 TAB-separated fields)" >&2
    exit 1
  fi
  [[ "$slug" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "extract-external-extra: invalid slug '$slug'" >&2; exit 1; }
  [[ "$key" == installers/* ]] && [[ "$key" != *".."* ]] && [[ "$key" != /* ]] && [[ "$key" != */ ]] || { echo "extract-external-extra: invalid R2 key '$key'" >&2; exit 1; }
  [[ "$expected_size" =~ ^[1-9][0-9]*$ ]] || { echo "extract-external-extra: invalid size '$expected_size' for '$slug'" >&2; exit 1; }

  base=${key##*/}
  [ -n "$base" ] && [ "$base" != "." ] && [ "$base" != ".." ] || { echo "extract-external-extra: invalid basename for '$key'" >&2; exit 1; }
  if [ -n "${seen_base[$base]:-}" ]; then
    echo "extract-external-extra: duplicate basename '$base' in group '$group'" >&2
    exit 1
  fi
  seen_base[$base]=1

  lock_row=$(awk -F'\t' -v k="$key" '{ sub(/\r$/, "") } !/^#/ && NF >= 4 && $1 == k { print $2 "\t" $3 "\t" $4; exit }' "$lock_file")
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

  if ! [[ "$remote_size" =~ ^[1-9][0-9]*$ ]] || [ "$remote_size" -gt "$max_object_bytes" ]; then
    echo "extract-external-extra: invalid or oversized remote ContentLength for $slug ($key): remote_size=$remote_size" >&2
    exit 1
  fi
  if ! [[ "$remote_etag" =~ ^[0-9A-Za-z._-]+$ ]]; then
    echo "extract-external-extra: invalid remote ETag for $slug ($key)" >&2
    exit 1
  fi
  if [ -n "$meta_sha256" ] && ! [[ "$meta_sha256" =~ ^[0-9a-f]{64}$ ]]; then
    echo "extract-external-extra: invalid R2 custom metadata sha256 for $slug ($key)" >&2
    exit 1
  fi

  dst="$group_dir/$base"
  aws s3 cp --only-show-errors "s3://$bucket/$key" "$dst"
  local_size=$(stat -c %s "$dst")
  if [ "$local_size" != "$remote_size" ]; then
    rm -f "$dst"
    echo "extract-external-extra: downloaded size mismatch for $slug ($key): local=$local_size remote=$remote_size" >&2
    exit 1
  fi

  computed_sha256=$(sha256sum "$dst" | awk '{print $1}')
  if [ -n "$meta_sha256" ] && [ "$computed_sha256" != "$meta_sha256" ]; then
    rm -f "$dst"
    echo "extract-external-extra: R2 custom metadata sha256 mismatch for $slug: computed=$computed_sha256 metadata=$meta_sha256" >&2
    exit 1
  fi

  mismatch_reasons=()
  if [ "$remote_size" != "$expected_size" ]; then
    mismatch_reasons+=("size mismatch")
  fi
  if [ "$remote_etag" != "$lock_etag" ]; then
    mismatch_reasons+=("ci/artifacts.lock ETag mismatch")
  fi
  if [ "$computed_sha256" != "$lock_sha256" ]; then
    mismatch_reasons+=("ci/artifacts.lock sha256 mismatch")
  fi
  if [ "${#mismatch_reasons[@]}" -gt 0 ]; then
    rm -f "$dst"
    reasons_str=$(printf '%s, ' "${mismatch_reasons[@]}")
    reasons_str=${reasons_str%, }
    echo "extract-external-extra: lock mismatch ($reasons_str) for $slug ($key): remote_size=$remote_size remote_etag=$remote_etag computed_sha256=$computed_sha256 (manifest_size=$expected_size lock_size=$lock_size lock_etag=$lock_etag lock_sha256=$lock_sha256)" >&2
    failed=1
    continue
  fi

  if [ "$failed" -ne 0 ]; then
    rm -f "$dst"
    continue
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

if [ "$failed" -ne 0 ]; then
  rm -rf "$group_dir"
  exit 1
fi
if [ "$matched" -eq 0 ]; then
  echo "extract-external-extra: no manifest entries matched group '$group' in $manifest" >&2
  exit 1
fi
ok_exit=1
echo "extract-external-extra: group '$group' ready ($matched installer(s))"
