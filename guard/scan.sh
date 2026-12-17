#!/usr/bin/env bash
# guard/scan.sh [--redact] [PATH...] : 依頼者のルールへの違反を、ファイルの内容から検出する。作業ジョブの判定ステップで呼ぶ。
# PATH が無いときは、BASE(既定 origin/main)からの変更ファイルを検査する。終了コード 0 = 指摘なし、1 = 指摘あり、2 = 使い方の誤り。
# --redact PATH...: PATH の中の vendor の一致を [伏せ字] に置き換えてから、同じ検査をする(報告の検査ステップだけで使う)。置き換えた行は「redact ファイル:行」を出力する(値は出さない)。ほかの規則の指摘は、従来どおり失敗にする。
# 規則名・ファイル・行番号を出力する。規則: vendor(L-005)、cfhex(lift/crates/*/tests/ のテストデータを除く。ci/artifacts.lock の 4 列目の ETag 形式の値を除く)・cfhost(L-006)、python(L-008)、mask(L-031: .github/workflows/ の下だけ)、wranglergen(L-032: wrangler の設定ファイルを作る・書く行。spec/・pm-work/・*.md は対象外)、zerocopy(L-107)、htmlclean(L-106: app/index.html の HTML コメントと hidden 属性を禁止)、flname(L-104: 製品所有の旧 FL 命名を禁止し、ゲスト PE 境界の allowlist は維持する)。scan 自身は一時ファイルを作らない(--redact は sed -i で書き換える)。
set -o pipefail
v1=anthr; v2=opic; vendor="$v1$v2"   # 名前を、このファイル自身に含めないため、半分ずつ
cfhex='(^|[^0-9A-Za-z])[0-9a-fA-F]{32}($|[^0-9A-Za-z])'
tdata='^lift/crates/[^/]+/tests/.+[.](rs|txt|tsv|hex)$'   # テストデータの場所(cfhex の対象から除く)
lockf='^ci/artifacts[.]lock$'   # ロックファイルのキー一覧。その 4 列目(ETag)は R2 の object の md5 で、識別子ではない(依頼者の承認)
cfhost='[A-Za-z0-9-]+\.r2\.cloudflarestorage\.com|[A-Za-z0-9-]+\.workers\.dev'
pyword='(^|[^[:alnum:]_.-])python3?(\.[0-9]+)*(\.exe)?($|[^[:alnum:]_./\\-]|\\$)'
mask='add-mask'   # 値を隠す命令(L-031)。ただし L-112/L-132 により setup-opencode/action.yml 内の $oidc/$token/$mask_val マスク行のみ限定許可
# L-104 Signature Studio 命名正規化 (Phase A+B): ゲスト PE 境界の allowlist に干渉せず、製品所有の旧 FL 識別子・ファイル名を再導入させない
flname='fl-studio-web|fl-web-(assets|cache|artifacts)|fl\.cabbagelettuce\.com|FL Studio [Ww]eb|FL Studio asks:|\.flpack([^A-Za-z0-9_]|$)|(^|[^A-Za-z0-9_])(fl-Oz|fl-engine-Oz|fl-engine|fl-render|fl-asset(-write)?|fl-probe-|data-fl-webview2|__flWorker|emscripten-fruity-v1|flpack1|flseedp1|FLSEEDP1|FLPK|fle-out|fle-open-url|fleAudioSab|FL_ASSETS_DIR|FL_PERF_LOG|flengine6\.wasm|extract-fl\.mjs|fl-installer|FruityEngine|FruityOptions|FruityHints|--fruity-hints|lastFle|PERF_EXIT_LAST_FLE_MAX|fle_[A-Za-z0-9_]+|FLE_[A-Z0-9_]+|fe-(build|decode|interp|pe|rt-rust|wasmgen)|fe_(build|decode|interp|pe|rt_rust|wasmgen)|--fle-args|rust-fe-build)([^A-Za-z0-9_]|$)|/fl/(state|cache|license)([^A-Za-z0-9_]|$)|fle: restart-requested|(["'"'"'`^]|\[err\] )fruity: '
flname_path='(^|/)(fle_|fe-|fruity|extract-fl|fl-installer)'
# L-107 ゼロコストレンダリング: app/src/ 配下でピクセルを JS<->WASM / Main<->Worker 境界へコピーする API を禁止する
zc_strict='\b(createImageData|toDataURL|toBlob|convertToBlob|createImageBitmap|drawImage)[[:space:]]*\(|\b(willReadFrequently|(fle|ss)_b2d_flush)\b|b2d-skia'
zc_imgdata='\b(getImageData|putImageData)[[:space:]]*\(|\bnew[[:space:]]+ImageData[[:space:]]*\('
w='wrangler[.]jsonc'   # wrangler の設定ファイル(L-032)。名前の語の境界で見る。読むだけの呼び出しは、書きの判定の前に取り除く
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
if [ "${1:-}" = --redact ]; then
  redact=1; shift
  [ "$#" -gt 0 ] || { echo "scan: --redact には PATH が要る" >&2; exit 2; }
fi
if [ "$#" -gt 0 ]; then files=("$@")
else
  diff_out=$(git -c core.quotePath=false diff --no-renames --name-only --diff-filter=ACMR "${BASE:-origin/main}"...HEAD) || { echo "scan: git diff failed" >&2; exit 2; }
  files=()
  if [ -n "$diff_out" ]; then mapfile -t files <<<"$diff_out"; fi
fi
n=0
rep() { printf '%s\t%s\n' "$1" "$2"; n=$((n+1)); }
# cfhex の検査に渡す行。ci/artifacts.lock の 4 列目(ETag)および L-032 で追跡する app/wrangler.jsonc の account_id 値だけを伏せる(行番号は変えない)。他の行・ファイルは従来どおり検査する
cfhex_src() {
  if [[ "$1" =~ $lockf ]]; then
    awk -F'\t' 'BEGIN { OFS = "\t" } /^#/ { print; next } NF >= 4 { h = $4; sub(/-[0-9]+$/, "", h); if (length(h) == 32 && h ~ /^[0-9a-fA-F]+$/ && $4 ~ /^[0-9a-fA-F]+(-[0-9]+)?$/) $4 = "-" } { print }' "$1"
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
  # テスト用の機械語・ピクセルデータは、32 桁の 16 進を多く含み、識別子ではない。テスト外の場所では、今まで通り検査する
  [[ "$f" =~ $tdata ]] || while read -r l; do rep cfhex "$f:$l"; done < <(cfhex_src "$f" | grep -nE -- "$cfhex" | cut -d: -f1)
  while read -r l; do rep cfhost "$f:$l"; done < <(grep -nE -- "$cfhost" "$f" | cut -d: -f1)
  case "$f" in
    .github/actions/setup-opencode/action.yml)
      while read -r l; do rep mask "$f:$l"; done < <(grep -nF -- "$mask" "$f" | grep -vE '^[0-9]+:[[:space:]]*echo[[:space:]]+"::add-mask::\$(oidc|token|mask_val)"[[:space:]]*$' | cut -d: -f1) ;;
    .github/workflows/*|.github/actions/*)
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
  # L-008 Python 禁止: tools/verify-kit/{*.sh,tools/*.sh} は CI 外のローカル検証キット、
  # pm-triage.mjs は先頭の CLIENT_ERROR_ACCEPT_FORBIDDEN_BINARIES 集合リテラル内の 'python'/'python3' 要素のみ限定除外。
  # tools/boot-check/screen-observe.mjs は意図的に除外せず、今後編集時は Node 実装へ置き換える。
  case "$f" in
    *.md|lift/crates/*/tests/*|tools/verify-kit/*.sh|tools/verify-kit/tools/*.sh) ;;
    tools/harness-v2/pm-triage.mjs)
      while read -r l; do rep python "$f:$l"; done < <(
        awk '
          !seen_set && /^const CLIENT_ERROR_ACCEPT_FORBIDDEN_BINARIES = new Set\(\[$/ { in_set=1; seen_set=1; print; next }
          in_set && /^\]);$/ { in_set=0; print; next }
          in_set && /^[[:space:]]*('\''python3?'\''|"python3?"),[[:space:]]*$/ { print ""; next }
          in_set && !/^[[:space:]]*('\''[a-z0-9_-]+'\''|"[a-z0-9_-]+"),?[[:space:]]*$/ { in_set=0 }
          { print }
        ' "$f" | grep -nE -- "$pyword" | grep -vE '^[0-9]+:[[:space:]]*(#|//|/\*|\*|<!--|--)' | cut -d: -f1
      ) ;;
    .github/*|ci/*|app/*|lift/*|driver/*|tools/*)
      case "$f" in *.py) rep python "$f:0" ;; esac
      while read -r l; do rep python "$f:$l"; done < <(grep -nE -- "$pyword" "$f" | grep -vE '^[0-9]+:[[:space:]]*(#|//|/\*|\*|<!--|--)' | grep -vE '^[0-9]+:#!.*(sh|bash|node)' | cut -d: -f1) ;;
  esac
  case "$f" in
    pm-work/*|docs/*|*.md|guard/scan.sh|spec/guard.test.sh|spec/harness-v2.test.mjs|tools/harness-v2/diff-review.mjs) ;;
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
echo "scan: $n finding(s) in ${#files[@]} file(s)." >&2
[ "$n" -eq 0 ]
