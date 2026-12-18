#!/usr/bin/env bash
# setup-dependabot-engine: fetch locked installers from R2_ARTIFACT into $RUNNER_TEMP/verified-assets, verifying size + SHA-256
# against ci/artifacts.lock / ci/external-installers.txt from the pinned trusted SHA (digests re-checked against lock-keys outputs).
# env: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY (R2_ARTIFACT), TRUSTED_SHA, EXP_LOCK, EXP_EXT, HOST_HIT, RES_HIT, PLUGINS_HIT, EXT_HIT
set -euo pipefail
[ -n "${AWS_ACCESS_KEY_ID:-}" ] && [ -n "${AWS_SECRET_ACCESS_KEY:-}" ] \
  || { echo "setup-dependabot-engine: R2_ARTIFACT credentials unavailable (warm caches required on merge_group)" >&2; exit 1; }
ref="${TRUSTED_SHA:-}"
exp_lock="${EXP_LOCK:-}"
exp_ext="${EXP_EXT:-}"
[[ "$ref" =~ ^[0-9a-f]{40}$ ]] && [[ "$exp_lock" =~ ^[0-9a-f]{64}$ ]] && [[ "$exp_ext" =~ ^[0-9a-f]{64}$ ]] \
  || { echo "setup-dependabot-engine: invalid pinned trusted ref" >&2; exit 1; }
tm="$RUNNER_TEMP/trusted-main-dep-fetch"
trap 'bash tools/harness/setup-trusted-ref.sh cleanup "$tm"' EXIT
bash tools/harness/setup-trusted-ref.sh create "$tm" --ref "$ref" >/dev/null
[ "$(sha256sum "$tm/ci/artifacts.lock" | cut -d' ' -f1)" = "$exp_lock" ] && [ "$(sha256sum "$tm/ci/external-installers.txt" | cut -d' ' -f1)" = "$exp_ext" ] \
  || { echo "setup-dependabot-engine: trusted lock digest mismatch" >&2; exit 1; }
vf() {
  local k=$1 f=$2 r sz sh _ ls cs
  [ -f "$f" ] && [ ! -L "$f" ] || return 1
  r=$(awk -F'\t' -v k="$k" '{sub(/\r$/,"")} !/^#/&&NF>=4&&$1==k{print $2"\t"$3"\t"$4;exit}' "$tm/ci/artifacts.lock")
  [ -n "$r" ] || return 1
  IFS=$'\t' read -r sz sh _ <<<"$r"
  [[ "$sz" =~ ^[1-9][0-9]*$ ]] && [[ "$sh" =~ ^[0-9a-f]{64}$ ]] || return 1
  ls=$(stat -c %s "$f")
  cs=$(sha256sum "$f" | awk '{print $1}')
  [ "$ls" = "$sz" ] && [ "$cs" = "$sh" ]
}
va="$RUNNER_TEMP/verified-assets"
rm -rf "$va"
mkdir -p "$va/external"
H="${HOST_HIT:-}"
R="${RES_HIT:-}"
P="${PLUGINS_HIT:-}"
E="${EXT_HIT:-}"
fk=installers/flstudio_win64_26.1.7.5653.exe
if [ "$H" != true ] || [ "$R" != true ] || [ "$P" != true ]; then
  aws s3 cp "s3://signature-studio-artifacts/$fk" "$va/host-installer.exe" && vf "$fk" "$va/host-installer.exe" \
    || { rm -f "$va/host-installer.exe"; echo "setup-dependabot-engine: failed lock verify $fk" >&2; exit 1; }
fi
if [ "$E" != true ] || [ "$H" != true ]; then
  mkdir -p lift/out-app/external
  while IFS= read -r k; do
    k=${k%$'\r'}
    [ -n "$k" ] || continue
    case "$k" in \#*) continue ;; esac
    [[ "$k" == installers/* && "$k" != *".."* && "$k" != */ ]] || exit 1
    d="$va/external/${k##*/}"
    e="lift/out-app/external/${k##*/}"
    if [ -f "$e" ] && vf "$k" "$e"; then
      [ "$e" -ef "$d" ] || cp -f "$e" "$d"
    else
      aws s3 cp "s3://signature-studio-artifacts/$k" "$d" && vf "$k" "$d" || { rm -f "$d"; echo "setup-dependabot-engine: failed lock verify $k" >&2; exit 1; }
      [ "$d" -ef "$e" ] || cp -f "$d" "$e"
    fi
  done < "$tm/ci/external-installers.txt"
fi
