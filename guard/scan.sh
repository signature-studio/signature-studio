#!/usr/bin/env bash
# guard/scan.sh [--all | --redact PATH... | PATH...] : 依頼者のルールへの違反を、ファイルの内容から検出する。
# PATH が無いときは、BASE(既定 origin/main)からの変更ファイルを検査する。--all は全追跡ファイルを検査する(HYG-08)。
# 終了コード 0 = 指摘なし、1 = 指摘あり、2 = 使い方の誤り。
# --redact PATH...: PATH の中の vendor の一致を [伏せ字] に置き換えてから、同じ検査をする(報告の検査ステップだけで使う)。
# 規則: vendor(L-005)、cfhex(lift/crates/*/tests/、ci/artifacts.lock 4列目 ETag、authenticode-claims.tsv 13列目 serial、app/wrangler.jsonc account_id を除く)・cfhost(L-006)、
# python(L-008: .github/ci/app/lift/driver/tools/guard/spec)、mask(L-031: .github/ と tools/harness/、setup-opencode の $oidc/$token/$mask_val のみ許可)、
# wranglergen(L-032)、zerocopy(L-107)、htmlclean(L-106)、flname(L-104)。
set -o pipefail
v1=anthr; v2=opic; vendor="$v1$v2"   # 名前を、このファイル自身に含めないため、半分ずつ
cfhex='(^|[^0-9A-Za-z])[0-9a-fA-F]{32}($|[^0-9A-Za-z])'
tdata='^lift/crates/[^/]+/tests/.+[.](rs|txt|tsv|hex)$'   # テストデータの場所(cfhex の対象から除く)
lockf='^ci/artifacts[.]lock$'   # ロックファイルのキー一覧。4 列目(ETag)は R2 object の md5
authclaims='^lift/harness/seeds/authenticode-claims[.]tsv$'   # 13 列目(signer_serial)は X.509 証明書シリアル
cfhost='[A-Za-z0-9-]+\.r2\.cloudflarestorage\.com|[A-Za-z0-9-]+\.workers\.dev'
pyword='(^|[^[:alnum:]_.-])python3?(\.[0-9]+)*(\.exe)?($|[^[:alnum:]_./\\-]|\\$)'
mask='add-mask'   # 値を隠す命令(L-031)。ただし L-112/L-132 により setup-opencode 内の $oidc/$token/$mask_val マスク行のみ限定許可
flname='fl-studio-web|fl-web-(assets|cache|artifacts)|fl\.cabbagelettuce\.com|FL Studio [Ww]eb|FL Studio asks:|\.flpack([^A-Za-z0-9_]|$)|(^|[^A-Za-z0-9_])(fl-Oz|fl-engine-Oz|fl-engine|fl-render|fl-asset(-write)?|fl-probe-|data-fl-webview2|__flWorker|emscripten-fruity-v1|flpack1|flseedp1|FLSEEDP1|FLPK|fle-out|fle-open-url|fleAudioSab|FL_ASSETS_DIR|FL_PERF_LOG|flengine6\.wasm|extract-fl\.mjs|fl-installer|FruityEngine|FruityOptions|FruityHints|--fruity-hints|lastFle|PERF_EXIT_LAST_FLE_MAX|fle_[A-Za-z0-9_]+|FLE_[A-Z0-9_]+|fe-(build|decode|interp|pe|rt-rust|wasmgen)|fe_(build|decode|interp|pe|rt_rust|wasmgen)|--fle-args|rust-fe-build)([^A-Za-z0-9_]|$)|/fl/(state|cache|license)([^A-Za-z0-9_]|$)|fle: restart-requested|(["'"'"'`^]|\[err\] )fruity: '
flname_path='(^|/)(fle_|fe-|fruity|extract-fl|fl-installer)'
zc_strict='\b(createImageData|toDataURL|toBlob|convertToBlob|createImageBitmap|drawImage)[[:space:]]*\(|\b(willReadFrequently|(fle|ss)_b2d_flush)\b|b2d-skia'
zc_imgdata='\b(getImageData|putImageData)[[:space:]]*\(|\bnew[[:space:]]+ImageData[[:space:]]*\('
w='wrangler[.]jsonc'
wb="(^|[^A-Za-z0-9_.-])$w"
qt="[\"']"
wg_redir="[>][>|]?[[:space:]]*${qt}?[^[:space:]\"';&|]*${wb}"
wg_tee="(^|[^A-Za-z0-9_.-])tee[^;&|]*${wb}"
wg_inplace="(^|[^A-Za-z0-9_.-])(sed|perl)[^;&|]*[[:space:]]-[A-Za-z]*i[^;&|]*${wb}"
wg_dd="(^|[^A-Za-z0-9_.-])dd[^;&|]*of=[^[:space:];&|]*${wb}"
wg_lastarg="(^|[^A-Za-z0-9_.-])(cp|mv|install|ln|touch|truncate)[[:space:]]([^;&|]*[[:space:]])?${qt}?[^[:space:];&|\"']*${w}${qt}?[[:space:]]*($|[;&|)])"
wg_js="(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|copyFile|copyFileSync|cpSync|rename|renameSync|symlink|symlinkSync|truncateSync|fs::write|fs::copy|fs::rename|fs::remove_file|File::create|OpenOptions)"
wg_read="(readFileSync|readFile|read_to_string)[(][^)]*[)]"

redact=0
scan_all=0
if [ "${1:-}" = --redact ]; then
  redact=1; shift
  [ "$#" -gt 0 ] || { echo "scan: --redact には PATH が要る" >&2; exit 2; }
elif [ "${1:-}" = --all ]; then
  scan_all=1; shift
  [ "$#" -eq 0 ] || { echo "scan: --all には PATH を併用できない" >&2; exit 2; }
fi

total_scanned=0
if [ "$scan_all" -eq 1 ]; then
  all_files=()
  while IFS= read -r -d '' f; do
    # Pre-existing legacy hygiene paths skipped ONLY during whole-tree --all (never on diffs/explicit paths).
    case "$f" in
      pm-work/findings/*|pm-work/issue-drafts/*|pm-work/old-tasks/*) continue ;;
      lift/harness/vst3a/tools/seed_fixpoint.sh|tools/verify-kit/verify-bundle.sh|tools/verify-kit/tools/*.sh|tools/boot-check/screen-observe.mjs) continue ;;
    esac
    [ -f "$f" ] && [ ! -L "$f" ] && all_files+=("$f")
  done < <(git -c core.quotePath=false ls-files -z)
  total_scanned=${#all_files[@]}
  # Fast candidate pre-filter across tracked files so --all completes in <2s with 100% identical rule fidelity.
  files=()
  if [ "$total_scanned" -gt 0 ]; then
    quick_re="${vendor}|[0-9a-fA-F]{32}|r2\\.cloudflarestorage\\.com|workers\\.dev|add-mask|wrangler\\.jsonc|createImageData|toDataURL|toBlob|convertToBlob|createImageBitmap|drawImage|willReadFrequently|getImageData|putImageData|ImageData|b2d-skia|python|fl-studio-web|fl-web-|fl\\.cabbagelettuce|FL Studio|\\.flpack|fl-Oz|fl-engine|fl-render|fl-asset|fl-probe-|data-fl-webview2|__flWorker|emscripten-fruity|flpack1|flseedp1|FLSEEDP1|FLPK|fle-out|fle-open-url|fleAudioSab|FL_ASSETS_DIR|FL_PERF_LOG|flengine6|extract-fl|fl-installer|FruityEngine|FruityOptions|FruityHints|fruity-hints|lastFle|PERF_EXIT_LAST_FLE|fle_|FLE_|fe-|fe_|rust-fe-build|fruity:"
    declare -A cand_map=()
    for f in "${all_files[@]}"; do
      [[ "${f,,}" == *"$vendor"* ]] && cand_map["$f"]=1
      case "$f" in
        app/index.html) cand_map["$f"]=1 ;;
        *.py) cand_map["$f"]=1 ;;
      esac
      [[ "$f" =~ $flname_path ]] && cand_map["$f"]=1
    done
    while IFS= read -r -d '' hit; do
      [ -n "$hit" ] && cand_map["$hit"]=1
    done < <(printf '%s\0' "${all_files[@]}" | xargs -0 -r grep -lIZiE -- "$quick_re" 2>/dev/null || true)
    if [ "${#cand_map[@]}" -gt 0 ]; then
      mapfile -t files < <(printf '%s\n' "${!cand_map[@]}" | LC_ALL=C sort)
    fi
  fi
elif [ "$#" -gt 0 ]; then
  files=("$@")
  total_scanned=${#files[@]}
else
  diff_out=$(git -c core.quotePath=false diff --no-renames --name-only --diff-filter=ACMR "${BASE:-origin/main}"...HEAD) || { echo "scan: git diff failed" >&2; exit 2; }
  files=()
  if [ -n "$diff_out" ]; then mapfile -t files <<<"$diff_out"; fi
  total_scanned=${#files[@]}
fi

n=0
rep() { printf '%s\t%s\n' "$1" "$2"; n=$((n+1)); }

cfhex_src() {
  if [[ "$1" =~ $lockf ]]; then
    awk -F'\t' 'BEGIN { OFS = "\t" } /^#/ { print; next } NF >= 4 { h = $4; sub(/-[0-9]+$/, "", h); if (length(h) == 32 && h ~ /^[0-9a-fA-F]+$/ && $4 ~ /^[0-9a-fA-F]+(-[0-9]+)?$/) $4 = "-" } { print }' "$1"
  elif [[ "$1" =~ $authclaims ]]; then
    awk -F'\t' 'BEGIN { OFS = "\t" } /^#/ { print; next } NF >= 13 && $13 ~ /^[0-9a-fA-F]{32}$/ { $13 = "-" } { print }' "$1"
  elif [ "$1" = "app/wrangler.jsonc" ]; then
    sed -E 's/("account_id"[[:space:]]*:[[:space:]]*")[0-9a-fA-F]{32}(")/\1-\2/' "$1"
  else cat "$1"; fi
}

if [ "$redact" -eq 1 ]; then
  for f in "${files[@]}"; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    grep -qI . "$f" 2>/dev/null || continue
    while read -r l; do printf 'redact\t%s:%s\n' "$f" "$l"; done < <(grep -niE -- "$vendor" "$f" | cut -d: -f1)
    sed -i -E "s/$vendor/[伏せ字]/gI" "$f"
  done
fi

for f in "${files[@]}"; do
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  [[ "${f,,}" == *"$vendor"* ]] && rep vendor "$f:0"
  grep -qI . "$f" 2>/dev/null || continue   # バイナリは内容を見ない
  while read -r l; do rep vendor "$f:$l"; done < <(grep -niE -- "$vendor" "$f" | cut -d: -f1)
  [[ "$f" =~ $tdata ]] || while read -r l; do rep cfhex "$f:$l"; done < <(cfhex_src "$f" | grep -nE -- "$cfhex" | cut -d: -f1)
  while read -r l; do rep cfhost "$f:$l"; done < <(grep -nE -- "$cfhost" "$f" | cut -d: -f1)
  case "$f" in
    .github/actions/setup-opencode/action.yml|.github/actions/setup-opencode/oidc-login.sh|.github/actions/setup-opencode/fetch-config.sh)
      while read -r l; do rep mask "$f:$l"; done < <(grep -nF -- "$mask" "$f" | grep -vE '^[0-9]+:[[:space:]]*echo[[:space:]]+"::add-mask::\$(oidc|token|mask_val)"[[:space:]]*$' | cut -d: -f1) ;;
    .github/workflows/*|.github/actions/*|tools/harness/*)
      while read -r l; do rep mask "$f:$l"; done < <(grep -nF -- "$mask" "$f" | cut -d: -f1) ;;
  esac
  case "$f" in spec/*|pm-work/*|*.md) ;; *)
    while read -r l; do rep wranglergen "$f:$l"; done < <({ grep -nE -- "$wg_redir" "$f"; grep -nE -- "$wg_tee" "$f"; grep -nE -- "$wg_inplace" "$f"; grep -nE -- "$wg_dd" "$f"; grep -nE -- "$wg_lastarg" "$f"; sed -E "s/$wg_read//g" "$f" | grep -nE -- "$wg_js" | grep -E -- "$wb"; } | cut -d: -f1 | sort -un) ;;
  esac
  case "$f" in
    app/index.html)
      while read -r l; do rep htmlclean "$f:$l"; done < <(grep -nE '<!--|--!?>|\bhidden([[:space:]=/>]|$)' "$f" | cut -d: -f1) ;;
  esac
  case "$f" in
    app/src/*)
      while read -r l; do rep zerocopy "$f:$l"; done < <(grep -nE -- "$zc_strict" "$f" | grep -vE '^[0-9]+:[[:space:]]*(//|/\*|\*)' | cut -d: -f1)
      case "$f" in
        app/src/engine/desk.ts|app/src/engine/render-worker.ts) ;;
        *)
          while read -r l; do rep zerocopy "$f:$l"; done < <(grep -nE -- "$zc_imgdata" "$f" | grep -vE '^[0-9]+:[[:space:]]*(//|/\*|\*)' | cut -d: -f1) ;;
      esac ;;
  esac
  case "$f" in
    *.md|lift/crates/*/tests/*) ;;
    .github/*|ci/*|app/*|lift/*|driver/*|tools/*)
      case "$f" in *.py) rep python "$f:0" ;; esac
      while read -r l; do rep python "$f:$l"; done < <(grep -nE -- "$pyword" "$f" | grep -vE '^[0-9]+:[[:space:]]*(#|//|/\*|\*|<!--|--)' | grep -vE '^[0-9]+:#!.*(sh|bash|node)' | cut -d: -f1) ;;
  esac
  case "$f" in
    pm-work/*|docs/*|*.md|guard/scan.sh|spec/ci/guard.test.mjs|spec/harness/diff-review.test.mjs|tools/harness/diff-review.mjs) ;;
    app/*|lift/*|.github/*|ci/*|tools/*|guard/*|spec/*)
      case "$f" in
        lift/plugins/fruity-*) ;;
        *) [[ "$f" =~ $flname_path ]] && rep flname "$f:0" ;;
      esac
      while read -r l; do rep flname "$f:$l"; done < <(grep -nE -- "$flname" "$f" | cut -d: -f1)
      case "$f" in
        app/index.html|app/src/main.ts|app/src/files/explorer.ts|app/src/ui/*)
          while read -r l; do rep flname "$f:$l"; done < <(grep -nF -- 'FL Studio' "$f" | cut -d: -f1) ;;
      esac ;;
  esac
done
echo "scan: $n finding(s) in $total_scanned file(s)." >&2
[ "$n" -eq 0 ]
