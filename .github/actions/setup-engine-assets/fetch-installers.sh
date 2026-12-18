#!/usr/bin/env bash
# setup-engine-assets: fetch locked installers from R2_ARTIFACT into $RUNNER_TEMP/verified-assets, verifying size + SHA-256
# against ci/artifacts.lock / ci/external-installers.txt read from the trusted ref (origin/main on pull_request & merge_group, else HEAD).
# env: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY (R2_ARTIFACT), HOST_HIT, RES_HIT, PLUGINS_HIT, EXT_HIT, GITHUB_EVENT_NAME, RUNNER_TEMP
set -euo pipefail
[ -n "${AWS_ACCESS_KEY_ID:-}" ] && [ -n "${AWS_SECRET_ACCESS_KEY:-}" ] \
  || { echo "setup-engine-assets: R2_ARTIFACT credentials unavailable (warm pull_request caches required on merge_group)" >&2; exit 1; }
tm="$RUNNER_TEMP/trusted-main-fetch"
trap 'bash tools/harness/setup-trusted-ref.sh cleanup "$tm"' EXIT
bash tools/harness/setup-trusted-ref.sh create "$tm" >/dev/null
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
    || { rm -f "$va/host-installer.exe"; echo "setup-engine-assets: failed lock verify $fk" >&2; exit 1; }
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
      aws s3 cp "s3://signature-studio-artifacts/$k" "$d" && vf "$k" "$d" || { rm -f "$d"; echo "setup-engine-assets: failed lock verify $k" >&2; exit 1; }
      [ "$d" -ef "$e" ] || cp -f "$d" "$e"
    fi
  done < "$tm/ci/external-installers.txt"
fi
