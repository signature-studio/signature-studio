#!/usr/bin/env bash
# tools/harness/run-engine-audit-imports.sh --out OUT_TSV [--root DIR] [--bin SS_WASMGEN] [--max-unresolved N]
# Runs `ss-wasmgen audit-imports` across FLEngine_x64.dll and every lifted module PE in lift/out-app/plugins/modules.tsv
# (IMP-01: mechanically measures, validates, and publishes the Win32 import denominator in CI; supports optional --max-unresolved N ceiling).
# Runs exclusively inside ci.yml build-engine via run-engine-gates.sh (exempt from L-138 agent-workflow exit-0 rule).
set -euo pipefail

out_tsv=""
root="."
wasmgen_bin=""
max_unresolved=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out)
      out_tsv=${2:?--out requires a value}
      shift 2
      ;;
    --root)
      root=${2:?--root requires a value}
      shift 2
      ;;
    --bin)
      wasmgen_bin=${2:?--bin requires a value}
      shift 2
      ;;
    --max-unresolved)
      max_unresolved=${2:?--max-unresolved requires a value}
      shift 2
      ;;
    *)
      echo "usage: run-engine-audit-imports.sh --out OUT_TSV [--root DIR] [--bin SS_WASMGEN] [--max-unresolved N]" >&2
      exit 2
      ;;
  esac
done

[ -n "$out_tsv" ] || { echo "run-engine-audit-imports: --out is required" >&2; exit 2; }
if [ -n "$max_unresolved" ] && ! [[ "$max_unresolved" =~ ^[0-9]+$ ]]; then
  echo "run-engine-audit-imports: --max-unresolved must be a non-negative integer (got $max_unresolved)" >&2
  exit 2
fi

wasmgen_bin=${wasmgen_bin:-$root/lift/target/release/ss-wasmgen}
modules_tsv="$root/lift/out-app/plugins/modules.tsv"
host_dir="$root/lift/out-app/host"
extra_imports="$root/lift/harness/seeds/ship6-imports.txt"
flengine="$host_dir/binaries/win64/FLEngine_x64.dll"

[ -x "$wasmgen_bin" ] || { echo "run-engine-audit-imports: missing executable ss-wasmgen: $wasmgen_bin" >&2; exit 1; }
[ -s "$modules_tsv" ] || { echo "run-engine-audit-imports: missing or empty modules.tsv: $modules_tsv" >&2; exit 1; }
[ -s "$extra_imports" ] || { echo "run-engine-audit-imports: missing or empty extra-imports table: $extra_imports" >&2; exit 1; }
[ -s "$flengine" ] || { echo "run-engine-audit-imports: missing FLEngine PE: $flengine" >&2; exit 1; }

declare -A seen_pes=()
pe_files=("$flengine")
seen_pes["$flengine"]=1
line_no=0

while IFS= read -r line || [ -n "$line" ]; do
  line_no=$((line_no + 1))
  [ -n "$line" ] || continue
  mapfile -t row_cols < <(awk -F'\t' '{ for (i = 1; i <= NF; i++) print $i }' <<<"$line")
  mod_name=${row_cols[0]:-}
  mod_src=${row_cols[1]:-}
  mod_base=${row_cols[2]:-}
  if [ "${#row_cols[@]}" -lt 3 ] || [ "${#row_cols[@]}" -gt 5 ] || [ -z "$mod_name" ] || [ -z "$mod_src" ] || [ -z "$mod_base" ]; then
    echo "run-engine-audit-imports: malformed modules.tsv row $line_no: $line" >&2
    exit 1
  fi
  if [[ "$mod_src" == /* ]] || [[ "$mod_src" == *..* ]]; then
    echo "run-engine-audit-imports: unsafe PE path in modules.tsv row $line_no: $mod_src" >&2
    exit 1
  fi
  pe="$host_dir/$mod_src"
  [ -s "$pe" ] || { echo "run-engine-audit-imports: missing module PE from modules.tsv row $line_no: $pe" >&2; exit 1; }
  if [ -z "${seen_pes[$pe]+x}" ]; then
    pe_files+=("$pe")
    seen_pes["$pe"]=1
  fi
done < "$modules_tsv"

if [ "${#pe_files[@]}" -lt 2 ]; then
  echo "run-engine-audit-imports: expected FLEngine plus at least 1 lifted module PE (got ${#pe_files[@]})" >&2
  exit 1
fi

mkdir -p "$(dirname "$out_tsv")"
cmd=("$wasmgen_bin" audit-imports --extra-imports "$extra_imports" --out "$out_tsv")
if [ -n "$max_unresolved" ]; then
  cmd+=(--max-unresolved "$max_unresolved")
fi
cmd+=("${pe_files[@]}")
"${cmd[@]}"

[ -s "$out_tsv" ] || { echo "run-engine-audit-imports: audit-imports produced empty output: $out_tsv" >&2; exit 1; }

all_row=$(awk -F'\t' '$1 == "#summary" && $2 == "all" { print $3, $4, $5 }' "$out_tsv")
read -r total resolved unresolved <<<"$all_row"
if ! [[ "${total:-}" =~ ^[0-9]+$ ]] || ! [[ "${resolved:-}" =~ ^[0-9]+$ ]] || ! [[ "${unresolved:-}" =~ ^[0-9]+$ ]]; then
  echo "run-engine-audit-imports: malformed #summary all row in $out_tsv" >&2
  exit 1
fi
if [ "$total" -le 0 ] || [ "$resolved" -le 0 ] || [ $((resolved + unresolved)) -ne "$total" ]; then
  echo "run-engine-audit-imports: invalid import denominator (total=$total resolved=$resolved unresolved=$unresolved)" >&2
  exit 1
fi

pct=$(awk -v r="$resolved" -v t="$total" 'BEGIN { printf "%.1f", (r * 100.0) / t }')
echo "run-engine-audit-imports: ${#pe_files[@]} PE images, ${total} distinct Win32 imports, ${resolved} resolved (${pct}%), ${unresolved} unresolved -> ${out_tsv}"

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    printf '### Win32 Import Denominator (`ss-wasmgen audit-imports`)\n\n'
    printf -- '- Audited PE images: **%d** (`FLEngine_x64.dll` + `%s`)\n' "${#pe_files[@]}" "$modules_tsv"
    printf -- '- Total distinct imports: **%d** | Resolved: **%d** (%s%%) | Unresolved: **%d**\n\n' "$total" "$resolved" "$pct" "$unresolved"
    printf '| Kind | Total | Resolved | Unresolved |\n|---|---:|---:|---:|\n'
    awk -F'\t' '$1 == "#summary" && $2 != "kind" { printf "| `%s` | %s | %s | %s |\n", $2, $3, $4, $5 }' "$out_tsv"
    printf '\n'
  } >> "$GITHUB_STEP_SUMMARY"
fi
