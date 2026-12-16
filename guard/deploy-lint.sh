#!/usr/bin/env bash
# guard/deploy-lint.sh [FILE...] : Strict GitHub Workflow Policy & Harness V2 workflow/action lint.
# When invoked with no arguments, scans ALL .github/workflows/*.yml(yaml) and .github/actions/*/action.yml(yaml) (C-09).
# Enforces across all workflows and Composite Actions:
# - Strict `on:` event allowlist ONLY (push, pull_request, pull_request_review, issues, issue_comment, projects_v2_item,
#   plus merge_group in app-ci.yml & engine-build.yml only) (C-12).
# - ZERO workflow_run, workflow_dispatch, workflow_call, schedule, or pull_request_target.
# - ZERO reusable workflow calls (`uses: .../.github/workflows/...`).
# - 100% immutable action pinning: either inherently-pinned local Composite Action (`$/...`),
#   bare 40-char commit SHA (`@<40hex>`), or a SHA-pinned dependency in `.github/workflows/actions.lock`.
# - ZERO [skip ci], [ci skip], add-mask (except L-112/L-132 $oidc/$token/$mask_val lines in setup-opencode), Makefile,
#   or direct push to main / refs/heads/main in agent-v2.yml (C-12).
bad=0
chk() { echo "deploy-lint: $1"; bad=1; }

lint_file() {
  local f=$1 bn max fdir lock cand line ref base_ref allowed_oidc_job allowed_events
  bn=$(basename "$f")
  case "$bn" in
    app-ci.yml) max=180 ;;
    engine-build.yml) max=360 ;;
    agent-v2.yml) max=400 ;;
    pr-review.yml) max=150 ;;
    pm-triage.yml) max=160 ;;
    quarantine.yml) max=100 ;;
    action.yml) max=120 ;;
    *) max=0; chk "未対応のワークフロー/アクション名($bn)" ;;
  esac
  [ -f "$f" ] || { chk "ファイルが無い($f)"; return 1; }
  fdir=$(cd "$(dirname "$f")" && pwd)
  [ "$(wc -l < "$f")" -le "$max" ] || chk "$f: $max 行を超えている($(wc -l < "$f") 行)"
  [ -z "$(git ls-files -- Makefile makefile GNUmakefile '*/Makefile' 2>/dev/null)" ] || chk "Makefile がある"
  grep -nE '\[skip ci\]|\[ci skip\]' "$f" >/dev/null && chk "$f: [skip ci] を置いている"
  if [ "$bn" = "action.yml" ] && [ "$(basename "$fdir")" = "setup-opencode" ]; then
    grep -nF 'add-mask' "$f" | grep -vE '^[0-9]+:[[:space:]]*echo[[:space:]]+"::add-mask::\$(oidc|token|mask_val)"[[:space:]]*$' >/dev/null && chk "$f: setup-opencode で許可外の add-mask を置いている(L-031/L-112/L-132)"
  else
    grep -nF 'add-mask' "$f" >/dev/null && chk "$f: add-mask を置いている(L-031)"
  fi
  grep -nE '^[[:space:]]*(workflow_run|workflow_dispatch|workflow_call|schedule|pull_request_target)[[:space:]]*:' "$f" >/dev/null && chk "$f: 禁止イベント(workflow_run/workflow_dispatch/workflow_call/schedule/pull_request_target)を含んでいる"
  grep -nE '^[[:space:]]*on:[[:space:]]*\[?[^#]*(workflow_run|workflow_dispatch|workflow_call|schedule|pull_request_target)' "$f" >/dev/null && chk "$f: on: 行に禁止イベントを含んでいる"
  if [ "$bn" != "app-ci.yml" ] && [ "$bn" != "engine-build.yml" ]; then
    grep -nE '^[[:space:]]*merge_group[[:space:]]*:|^[[:space:]]*on:[[:space:]]*\[?[^#]*\bmerge_group\b' "$f" >/dev/null && chk "$f: merge_group イベントは app-ci.yml と engine-build.yml のみ許可"
  fi
  # Strict on: event allowlist for all workflows (C-12)
  if [ "$bn" != "action.yml" ]; then
    allowed_events='^(push|pull_request|pull_request_review|issues|issue_comment|projects_v2_item)$'
    if [ "$bn" = "app-ci.yml" ] || [ "$bn" = "engine-build.yml" ]; then
      allowed_events='^(push|pull_request|merge_group|pull_request_review|issues|issue_comment|projects_v2_item)$'
    fi
    awk -v allow="$allowed_events" '
      /^["'"'"']?on["'"'"']?[[:space:]]*:/ {
        in_on = 1
        ev_indent = 0
        rest = $0
        sub(/^["'"'"']?on["'"'"']?[[:space:]]*:[[:space:]]*/, "", rest)
        sub(/[[:space:]]*#.*$/, "", rest)
        if (rest != "") {
          if (rest ~ /^\[/) {
            gsub(/^\[|\][[:space:]]*$/, "", rest)
            n = split(rest, parts, ",")
            for (i = 1; i <= n; i++) {
              ev = parts[i]
              gsub(/^[[:space:]"'"'"']+|[[:space:]"'"'"']+$/, "", ev)
              if (ev != "") { count++; if (ev !~ allow) { bad = 1; bad_ev = ev } }
            }
          } else {
            gsub(/^[[:space:]"'"'"']+|[[:space:]"'"'"']+$/, "", rest)
            if (rest != "") { count++; if (rest !~ allow) { bad = 1; bad_ev = rest } }
          }
          in_on = 0
        }
        next
      }
      in_on && /^[^[:space:]#]/ { in_on = 0 }
      in_on && /^[[:space:]]*(#|$)/ { next }
      in_on {
        match($0, /^[[:space:]]*/)
        ind = RLENGTH
        if (ev_indent == 0) ev_indent = ind
        if (ind == ev_indent) {
          line = substr($0, ind + 1)
          sub(/[[:space:]]*#.*$/, "", line)
          if (line ~ /^-[[:space:]]+/) {
            sub(/^-[[:space:]]+/, "", line)
            gsub(/^[[:space:]"'"'"']+|[[:space:]"'"'"']+$/, "", line)
            if (line != "") { count++; if (line !~ allow) { bad = 1; bad_ev = line } }
          } else if (line ~ /^["'"'"']?[A-Za-z0-9_-]+["'"'"']?[[:space:]]*:/) {
            ev = line
            sub(/[[:space:]]*:.*$/, "", ev)
            gsub(/^["'"'"']+|["'"'"']+$/, "", ev)
            count++
            if (ev !~ allow) { bad = 1; bad_ev = ev }
          }
        }
      }
      END {
        if (bad) { print bad_ev; exit 1 }
        if (count == 0) { print "(missing on:)"; exit 1 }
      }
    ' "$f" >/dev/null || chk "$f: 許可リスト外の on: イベントを含んでいる(C-12)"
  fi
  grep -nE '^[[:space:]]*(-[[:space:]]*)?uses:[[:space:]]*.*[.]github/workflows/' "$f" >/dev/null && chk "$f: reusable workflow (workflow_call) 呼び出しは禁止(Composite Action のみ)"
  local PERMS='actions|attestations|checks|contents|deployments|issues|models|packages|pages|pull-requests|repository-projects|security-events|statuses'
  grep -nE "^[[:space:]]+(${PERMS})[[:space:]]*:[[:space:]]*['\"]?write(['\"]|[[:space:]#},]|$)|^[[:space:]]*permissions[[:space:]]*:[[:space:]]*(['\"]?write-all(['\"]|[[:space:]#]|$)|\{[^}]*(${PERMS}|id-token)[[:space:]]*:[[:space:]]*['\"]?write(['\"]|[[:space:]#},]))" "$f" >/dev/null && chk "$f: github.token への write 権限付与は禁止(L-109: App トークンを使う)"
  allowed_oidc_job=""
  case "$bn" in
    agent-v2.yml) allowed_oidc_job="worker" ;;
    pr-review.yml) allowed_oidc_job="llm-review" ;;
    pm-triage.yml) allowed_oidc_job="pm-plan" ;;
  esac
  awk -v allowed="$allowed_oidc_job" '
    /^jobs[[:space:]]*:/ { in_jobs = 1; job = ""; next }
    /^[^[:space:]#]/ { in_jobs = 0; job = "" }
    in_jobs && /^[[:space:]]{2}[A-Za-z0-9_-]+[[:space:]]*:/ { job = $1; sub(/:.*/, "", job) }
    /^[[:space:]]+id-token[[:space:]]*:[[:space:]]*['"'"'"]?write(['"'"'"]|[[:space:]#},]|$)/ {
      if (!(in_jobs && allowed != "" && job == allowed)) bad = 1
    }
    END { exit(bad ? 1 : 0) }
  ' "$f" || chk "$f: id-token: write は OpenCode OIDC ジョブのジョブ単位のみ許可(L-109/L-112)"

  # Locate actions.lock relative to workflow/action file (repo root/.github/workflows/actions.lock)
  lock=""
  for cand in "$fdir/actions.lock" "$fdir/../../workflows/actions.lock"; do
    [ -f "$cand" ] && { lock=$cand; break; }
  done

  # Every `uses:` must be:
  #   1) inherently-pinned local Composite Action: `$/\.github/actions/<name>`
  #   2) bare 40-char commit SHA: `owner/repo(/sub)?@<40hex>`
  #   3) exact ref locked with a 40-char `commit: 'sha1-<40hex>'` entry in actions.lock
  while IFS= read -r line; do
    ref=$(printf '%s\n' "$line" | sed -E 's/^[[:space:]]*(-[[:space:]]*)?uses:[[:space:]]*//; s/[[:space:]]*#.*$//; s/^[[:space:]]+//; s/[[:space:]]+$//')
    [ -n "$ref" ] || continue
    if printf '%s\n' "$ref" | grep -qE '^\$/\.github/actions/[A-Za-z0-9_.-]+$'; then
      continue
    fi
    if printf '%s\n' "$ref" | grep -qE '^[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+@[0-9a-f]{40}$'; then
      continue
    fi
    # Normalize subpath action (e.g. runs-on/cache/restore@v5.0.7 -> runs-on/cache@v5.0.7) for actions.lock lookup
    base_ref=$(printf '%s\n' "$ref" | sed -E 's|^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/[^@]+(@.+)$|\1\2|')
    if [ -n "$lock" ] && awk -v dep="$base_ref" '
      $0 == "    \x27" dep "\x27:" { in_dep = 1; next }
      in_dep && /^    \x27/ { in_dep = 0 }
      in_dep && /commit: \x27sha1-[0-9a-f]{40}\x27/ { found = 1 }
      END { exit(found ? 0 : 1) }
    ' "$lock"; then
      continue
    fi
    chk "$f: 未固定のアクション参照($ref) — 40桁SHA または actions.lock / \$/.github/actions/* が必要"
  done < <(grep -E '^[[:space:]]*(-[[:space:]]*)?uses:[[:space:]]*' "$f" || true)

  if [ "$bn" = "agent-v2.yml" ]; then
    grep -nE 'git[[:space:]]+push[^#]*([[:space:]]|[+:])(refs/heads/)?main([[:space:]"'"'"';|&]|$)' "$f" >/dev/null && chk "$f: agent-v2.yml は main へ直接 push しない(PR ブランチのみ)"
  fi
}

targets=()
if [ "$#" -gt 0 ]; then
  targets=("$@")
else
  for p in .github/workflows/*.yml .github/workflows/*.yaml .github/actions/*/action.yml .github/actions/*/action.yaml; do
    [ -e "$p" ] && targets+=("$p")
  done
  if [ "${#targets[@]}" -eq 0 ]; then
    chk "検査対象のワークフロー/アクションが見つからない"
  fi
fi

for target in "${targets[@]}"; do
  lint_file "$target"
done
[ "$bad" -eq 0 ]
