#!/usr/bin/env bash
# guard/deploy-lint.sh [FILE...] : Harness V3 Structural GitHub Workflow & Composite Action Lint (TST-10, DLV-06, HRN-15).
# Replaces arbitrary YAML total-line-count ceilings with structural invariants:
# - Exact V3 workflow set ONLY: ci.yml, worker.yml, review.yml, pm.yml, quarantine.yml, dispatch.yml (+ .github/actions/*/action.yml).
# - Strict per-workflow `on:` event allowlist:
#     * dispatch.yml is the SOLE workflow allowed to trigger on `issue_comment` (ADR-008 / Path B).
#     * quarantine.yml is the SOLE workflow allowed to trigger on `workflow_dispatch`.
#     * worker.yml and pm.yml are strictly `workflow_call`-only (eliminates HRN-03 external issue triggers).
#     * ZERO `workflow_run`, `schedule`, or `pull_request_target` anywhere.
# - Reusable workflow calls (`uses: ./.github/workflows/...`) allowed ONLY inside dispatch.yml (targeting ci/worker/review/pm).
# - 100% immutable SHA pinning via `.github/workflows/actions.lock` (40-char `sha1-<40hex>` + `owner_id`/`repo_id`, verified by `gh actions-lock --verify`) + inherently-pinned local `$/.github/actions/*` (DLV-06).
# - Job-scoped permissions only: ZERO write grants on `github.token` (L-109); `id-token: write` strictly on OIDC jobs (L-112).
# - No long inline scripts (HRN-15): every `run:` block <= 15 lines, <= 220 chars/line, ZERO `${{ ... }}` inside `run:` bodies.
# - Block-style YAML for `on:`, `jobs:`, `steps:` (L-101); ZERO Makefile, `[skip ci]`, or unapproved `add-mask` (L-031/L-112/L-132).
set -euo pipefail

bad=0
chk() { echo "deploy-lint: $1"; bad=1; }

lint_file() {
  local f=$1 bn fdir lock cand line ref base_ref sha allowed_events allowed_oidc_jobs
  bn=$(basename "$f")
  [ -f "$f" ] || { chk "ファイルが無い($f)"; return 1; }
  fdir=$(cd "$(dirname "$f")" && pwd)

  case "$bn" in
    ci.yml|worker.yml|review.yml|pm.yml|quarantine.yml|dispatch.yml|action.yml) ;;
    *) chk "未対応のワークフロー/アクション名($bn)" ;;
  esac

  [ -z "$(git ls-files -- Makefile makefile GNUmakefile '*/Makefile' 2>/dev/null)" ] || chk "Makefile がある"
  grep -nE '\[skip ci\]|\[ci skip\]' "$f" >/dev/null && chk "$f: [skip ci] を置いている"

  # L-031 / L-112 / L-132: add-mask forbidden everywhere except the 3 approved lines in setup-opencode/action.yml
  case "$f" in
    */setup-opencode/action.yml|.github/actions/setup-opencode/action.yml)
      if grep -nF 'add-mask' "$f" | grep -vE '^[0-9]+:[[:space:]]*echo[[:space:]]+"::add-mask::\$(oidc|token|mask_val)"[[:space:]]*$' >/dev/null; then
        chk "$f: add-mask は setup-opencode の \$oidc/\$token/\$mask_val のみ許可(L-031/L-112/L-132)"
      fi
      ;;
    *)
      if grep -nF 'add-mask' "$f" >/dev/null; then
        chk "$f: add-mask を置いている(L-031)"
      fi
      ;;
  esac

  # Globally forbidden triggers
  if grep -nE '^[[:space:]]*(workflow_run|schedule|pull_request_target)[[:space:]]*:' "$f" >/dev/null \
    || grep -nE '^[[:space:]]*on:[[:space:]]*\[?[^#]*(workflow_run|schedule|pull_request_target)' "$f" >/dev/null; then
    chk "$f: 禁止イベント(workflow_run/schedule/pull_request_target)を含んでいる"
  fi

  # workflow_dispatch ONLY allowed in quarantine.yml
  if [ "$bn" != "quarantine.yml" ]; then
    if grep -nE '^[[:space:]]*workflow_dispatch[[:space:]]*:' "$f" >/dev/null \
      || grep -nE '^[[:space:]]*on:[[:space:]]*\[?[^#]*\bworkflow_dispatch\b' "$f" >/dev/null; then
      chk "$f: workflow_dispatch は quarantine.yml のみ許可"
    fi
  fi

  # issue_comment ONLY allowed in dispatch.yml (Path B sole router)
  if [ "$bn" != "dispatch.yml" ]; then
    if grep -nE '^[[:space:]]*issue_comment[[:space:]]*:' "$f" >/dev/null \
      || grep -nE '^[[:space:]]*on:[[:space:]]*\[?[^#]*\bissue_comment\b' "$f" >/dev/null; then
      chk "$f: issue_comment は dispatch.yml のみ許可(ADR-008)"
    fi
  fi

  # Strict per-workflow `on:` event allowlist + block-style check (L-101)
  if [ "$bn" != "action.yml" ]; then
    case "$bn" in
      ci.yml) allowed_events='^(push|pull_request|merge_group|workflow_call)$' ;;
      worker.yml) allowed_events='^workflow_call$' ;;
      review.yml) allowed_events='^(pull_request|workflow_call)$' ;;
      pm.yml) allowed_events='^workflow_call$' ;;
      quarantine.yml) allowed_events='^(workflow_dispatch|pull_request)$' ;;
      dispatch.yml) allowed_events='^issue_comment$' ;;
      *) allowed_events='^$' ;;
    esac
    if grep -nE '^(on|jobs):[[:space:]]*[\[{]|^[[:space:]]+steps:[[:space:]]*\[' "$f" >/dev/null; then
      chk "$f: on:/jobs:/steps: はブロックスタイル YAML で記述する(L-101)"
    fi
    awk -v allow="$allowed_events" '
      /^["'"'"']?on["'"'"']?[[:space:]]*:/ {
        in_on = 1; ev_indent = 0
        rest = $0
        sub(/^["'"'"']?on["'"'"']?[[:space:]]*:[[:space:]]*/, "", rest)
        sub(/[[:space:]]*#.*$/, "", rest)
        if (rest != "") {
          if (rest ~ /^\[/) {
            gsub(/^\[|\][[:space:]]*$/, "", rest)
            n = split(rest, parts, ",")
            for (i = 1; i <= n; i++) {
              ev = parts[i]; gsub(/^[[:space:]"'"'"']+|[[:space:]"'"'"']+$/, "", ev)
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
        match($0, /^[[:space:]]*/); ind = RLENGTH
        if (ev_indent == 0) ev_indent = ind
        if (ind == ev_indent) {
          line = substr($0, ind + 1); sub(/[[:space:]]*#.*$/, "", line)
          if (line ~ /^-[[:space:]]+/) {
            sub(/^-[[:space:]]+/, "", line); gsub(/^[[:space:]"'"'"']+|[[:space:]"'"'"']+$/, "", line)
            if (line != "") { count++; if (line !~ allow) { bad = 1; bad_ev = line } }
          } else if (line ~ /^["'"'"']?[A-Za-z0-9_-]+["'"'"']?[[:space:]]*:/) {
            ev = line; sub(/[[:space:]]*:.*$/, "", ev); gsub(/^["'"'"']+|["'"'"']+$/, "", ev)
            count++; if (ev !~ allow) { bad = 1; bad_ev = ev }
          }
        }
      }
      END {
        if (bad) { print bad_ev; exit 1 }
        if (count == 0) { print "(missing on:)"; exit 1 }
      }
    ' "$f" >/dev/null || chk "$f: 許可リスト外の on: イベントを含んでいる(ADR-011)"
  fi

  # Reusable workflow calls allowed ONLY inside dispatch.yml targeting ci/worker/review/pm
  while IFS= read -r line; do
    ref=$(printf '%s\n' "$line" | sed -E 's/^[[:space:]]*(-[[:space:]]*)?uses:[[:space:]]*//; s/[[:space:]]*#.*$//; s/^[[:space:]]+//; s/[[:space:]]+$//')
    if [ "$bn" != "dispatch.yml" ]; then
      chk "$f: reusable workflow 呼び出し($ref)は dispatch.yml のみ許可"
    elif ! printf '%s\n' "$ref" | grep -qE '^\./\.github/workflows/(ci|worker|review|pm)\.yml$'; then
      chk "$f: 許可外の reusable workflow 呼び出し($ref)"
    fi
  done < <(grep -E '^[[:space:]]*(-[[:space:]]*)?uses:[[:space:]]*.*\.github/workflows/' "$f" || true)

  # L-109: zero write permissions on github.token
  local PERMS='actions|attestations|checks|contents|deployments|issues|models|packages|pages|pull-requests|repository-projects|security-events|statuses'
  if grep -nE "^[[:space:]]+(${PERMS})[[:space:]]*:[[:space:]]*['\"]?write(['\"]|[[:space:]#},]|$)|^[[:space:]]*permissions[[:space:]]*:[[:space:]]*(['\"]?write-all(['\"]|[[:space:]#]|$)|\{[^}]*(${PERMS}|id-token)[[:space:]]*:[[:space:]]*['\"]?write(['\"]|[[:space:]#},]))" "$f" >/dev/null; then
    chk "$f: github.token への write 権限付与は禁止(L-109: App トークンを使う)"
  fi

  # L-112: id-token: write strictly job-scoped on OIDC jobs
  allowed_oidc_jobs=""
  case "$bn" in
    worker.yml) allowed_oidc_jobs="^worker$" ;;
    review.yml) allowed_oidc_jobs="^llm-review$" ;;
    pm.yml) allowed_oidc_jobs="^pm-plan$" ;;
    dispatch.yml) allowed_oidc_jobs="^(worker|pm|review-recheck)$" ;;
  esac
  awk -v allowed="$allowed_oidc_jobs" '
    /^jobs[[:space:]]*:/ { in_jobs = 1; job = ""; next }
    /^[^[:space:]#]/ { in_jobs = 0; job = "" }
    in_jobs && /^[[:space:]]{2}[A-Za-z0-9_-]+[[:space:]]*:/ { job = $1; sub(/:.*/, "", job) }
    /^[[:space:]]+id-token[[:space:]]*:[[:space:]]*['"'"'"]?write(['"'"'"]|[[:space:]#},]|$)/ {
      if (!(in_jobs && allowed != "" && job ~ allowed)) bad = 1
    }
    END { exit(bad ? 1 : 0) }
  ' "$f" || chk "$f: id-token: write は OpenCode OIDC ジョブのジョブ単位のみ許可(L-109/L-112)"

  # DLV-06: 100% immutable 40-char SHA + owner_id/repo_id pinning via actions.lock (GitHub Actions rejects bare SHAs when actions.lock is present)
  lock=""
  for cand in "$fdir/actions.lock" "$fdir/../../workflows/actions.lock"; do
    [ -f "$cand" ] && { lock=$cand; break; }
  done

  while IFS= read -r line; do
    ref=$(printf '%s\n' "$line" | sed -E 's/^[[:space:]]*(-[[:space:]]*)?uses:[[:space:]]*//; s/[[:space:]]*#.*$//; s/^[[:space:]]+//; s/[[:space:]]+$//')
    [ -n "$ref" ] || continue
    if printf '%s\n' "$ref" | grep -qE '^\$/\.github/actions/[A-Za-z0-9_.-]+$'; then
      continue
    fi
    if [ "$bn" = "dispatch.yml" ] && printf '%s\n' "$ref" | grep -qE '^\./\.github/workflows/(ci|worker|review|pm)\.yml$'; then
      continue
    fi
    if printf '%s\n' "$ref" | grep -qE '^[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+@[0-9a-f]{40}$'; then
      if [ -n "$lock" ]; then
        chk "$f: actions.lock 使用中は bare 40桁SHA ($ref) を書かず actions.lock の固定タグを使うこと(startup_failure 回避)"
      fi
      continue
    fi
    # Normalize subpath action (e.g. runs-on/cache/restore@v5.0.7 -> runs-on/cache@v5.0.7) for actions.lock lookup
    base_ref=$(printf '%s\n' "$ref" | sed -E 's|^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/[^@]+(@.+)$|\1\2|')
    if [ -n "$lock" ] && awk -v dep="$base_ref" '
      $0 == "    \x27" dep "\x27:" { in_dep = 1; has_sha = 0; has_owner = 0; has_repo = 0; next }
      in_dep && /^    \x27/ { in_dep = 0 }
      in_dep && /commit: \x27sha1-[0-9a-f]{40}\x27/ { has_sha = 1 }
      in_dep && /owner_id: [0-9]+/ { has_owner = 1 }
      in_dep && /repo_id: [0-9]+/ { has_repo = 1 }
      in_dep && has_sha && has_owner && has_repo { found = 1 }
      END { exit(found ? 0 : 1) }
    ' "$lock"; then
      continue
    fi
    chk "$f: 未固定のアクション参照($ref) — actions.lock の 40桁SHA固定 または \$/.github/actions/* が必要(DLV-06)"
  done < <(grep -E '^[[:space:]]*(-[[:space:]]*)?uses:[[:space:]]*' "$f" || true)

  # HRN-15 / HRN-25: no inline run: > 15 lines, no run: line > 220 chars, no ${{ }} inside run: bodies
  awk -v fname="$f" '
    function check_run(   i, n) {
      if (!in_run) return
      if (r_lines > 15) { printf("deploy-lint: %s:%d: inline run: が 15 行を超えている(%d 行, tools/harness/ へ抽出すること)\n", fname, r_start, r_lines); bad = 1 }
      in_run = 0; r_lines = 0
    }
    {
      if (in_run) {
        if ($0 ~ /^[[:space:]]*$/) { r_lines++; next }
        match($0, /^[[:space:]]*/); ind = RLENGTH
        if (ind > r_ind) {
          r_lines++
          t = $0; sub(/^[[:space:]]+/, "", t)
          if (length(t) > 220) { printf("deploy-lint: %s:%d: inline run: 行が 220 文字を超えている(%d 文字)\n", fname, NR, length(t)); bad = 1 }
          if (index($0, "${{") > 0) { printf("deploy-lint: %s:%d: inline run: 内に ${{ }} を直接展開しない(env: 経由で渡す)\n", fname, NR); bad = 1 }
          next
        }
        check_run()
      }
      if ($0 ~ /^[[:space:]]*(-[[:space:]]+)?run:[[:space:]]*/) {
        match($0, /^[[:space:]]*/); base_ind = RLENGTH
        dash = ($0 ~ /^[[:space:]]*-[[:space:]]+run:/) ? 2 : 0
        rest = $0; sub(/^[[:space:]]*(-[[:space:]]+)?run:[[:space:]]*/, "", rest)
        if (rest ~ /^(\||>)[-+0-9]*([[:space:]]*#.*)?$/) {
          in_run = 1; r_ind = base_ind + dash; r_start = NR; r_lines = 0
        } else {
          if (length(rest) > 220) { printf("deploy-lint: %s:%d: inline run: 行が 220 文字を超えている(%d 文字)\n", fname, NR, length(rest)); bad = 1 }
          if (index(rest, "${{") > 0) { printf("deploy-lint: %s:%d: inline run: 内に ${{ }} を直接展開しない(env: 経由で渡す)\n", fname, NR); bad = 1 }
        }
      }
    }
    END { check_run(); exit(bad ? 1 : 0) }
  ' "$f" || bad=1

  if [ "$bn" = "worker.yml" ]; then
    if grep -nE 'git[[:space:]]+push[^#]*([[:space:]]|[+:])(refs/heads/)?main([[:space:]"'"'"';|&]|$)' "$f" >/dev/null; then
      chk "$f: worker.yml は main へ直接 push しない(PR ブランチのみ)"
    fi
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
