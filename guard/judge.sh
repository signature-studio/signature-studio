#!/usr/bin/env bash
# guard/judge.sh BASE TASKFILE [ACCEPT_LOG] : Harness V2 pre-PR / task judge.
# Hardened against V1 loopholes:
# 0) Fails if BASE ref cannot be read.
# 1) Clean working tree + no [skip ci] / deploy-bypass markers in commits.
# 2) Uses --diff-filter=AMD (catches deleted tests/guards/OPFS invariants).
# 3) Blocks adding expectFail/expectStop suppressions inside gating smoke/regression suites.
# 4) Runs ALL trusted static/policy/spec gates (clean tree, [skip ci], expectFail, place-plugin-dlls,
#    scan.sh, flags.sh, spec/guard.test.sh, spec/workflow.test.sh) BEFORE executing untrusted worker
#    unit tests or TASKFILE accept commands, wrapped in main() so disk edits cannot alter control flow.
# 5) Always runs TASKFILE accept command mechanically (zero skip flags), writes ACCEPT_LOG strictly
#    after accept exits, and re-verifies HEAD & tracked files were not modified during accept.
#    Note: accept runs worker-modified code/tests; independent verification comes from static gates,
#    PR CI, and oc-pm diff review.
main() {
  local base=${1:?usage: guard/judge.sh BASE TASKFILE [ACCEPT_LOG]}
  local task=${2:?usage: guard/judge.sh BASE TASKFILE [ACCEPT_LOG]}
  local accept_log=${3:-}
  local here root cwd_real git_common git_cfg pre_head gating_patch cmd accept_out accept_rc s out
  local -a changed_amd files
  here=$(cd "$(dirname "$0")" && pwd)
  root=$(cd "$here/.." && pwd)
  cwd_real=$(pwd -P)
  unset BASH_ENV ENV GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_EXEC_PATH LD_PRELOAD
  sgit() { PATH="${TRUSTED_SYS_PATH:-$PATH}" GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 git -c diff.noprefix=false -c diff.mnemonicPrefix=false -c diff.renames=false -c core.quotePath=false -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null "$@"; }
  git_common=$(sgit rev-parse --git-common-dir 2>/dev/null) || { echo "judge: git リポジトリではない"; exit 1; }
  git_cfg="$git_common/config"
  if [ -L .git ] || [ -L "$git_cfg" ] || [ -e "$git_common/info/grafts" ] || [ -e "$git_common/objects/info/alternates" ] || [ -d "$git_common/refs/replace" ] || { [ -f "$git_cfg" ] && GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git config --no-includes --file "$git_cfg" --name-only --get-regexp '^(filter\.|include\.|includeIf\.|extensions\.worktreeConfig)' >/dev/null 2>&1; }; then
    echo "judge: ローカル .git に禁止設定(filter/include/grafts/alternates/replace)またはシンボリックリンクがあるため拒否"
    exit 1
  fi
  sgit diff --no-ext-diff --no-textconv --no-renames -z --name-only --diff-filter=AMD "$base"...HEAD >/dev/null || { echo "judge: base の ref を読めない: $base"; exit 1; }
  pre_head=$(sgit rev-parse HEAD) || { echo "judge: HEAD を読めない"; exit 1; }
  mapfile -d '' changed_amd < <(sgit diff --no-ext-diff --no-textconv --no-renames -z --name-only --diff-filter=AMD "$base"...HEAD)
  mapfile -d '' files < <(sgit diff --no-ext-diff --no-textconv --no-renames -z --name-only --diff-filter=AM "$base"...HEAD)
  if [ -n "$(sgit status --porcelain)" ]; then echo "judge: commit していない変更がある"; sgit status --short | head -20; exit 1; fi
  if sgit log --format=%B "$base..HEAD" | grep -qiE 'skip ci|ci skip|no ci|skip actions|actions skip|NO_CI'; then echo "judge: commit の題名・本文に、deploy を止めるマーカー(skip ci など)がある"; exit 1; fi

  # Block weakening gating smoke/regression scenarios with expectFail / expectStop
  gating_patch=$(sgit diff --no-ext-diff --no-textconv --no-renames --unified=0 --diff-filter=AM "$base"...HEAD -- tools/e2e/scenarios/smoke tools/e2e/scenarios/regression)
  if printf '%s\n' "$gating_patch" | grep -qE '^\+[^+].*\b(expectFail|expectStop)[[:space:]]*:[[:space:]]*([^[:space:]n]|n[^u])'; then
    echo "judge: ゲートの E2E シナリオ(smoke/regression)に expectFail/expectStop を足すことは禁止"
    exit 1
  fi

  # 1) Trusted static/policy/spec gates MUST run BEFORE any untrusted worker tests or accept code
  if [ -d lift/plugins ] && [ -f "$root/tools/place-plugin-dlls.mjs" ]; then node "$root/tools/place-plugin-dlls.mjs" --root "$cwd_real" || echo "judge: 作業ツリーに無い DLL がある、または配置できなかった(上の行。missing はソース元が無いもの、mismatch は sha256 が一致しないもの)"; fi
  if [ "${#files[@]}" -gt 0 ]; then bash "$here/scan.sh" "${files[@]}" || { echo "judge: 違反がある"; exit 1; }; fi
  bash "$here/flags.sh" "$base" HEAD || { echo "judge: 製品に新しいフラグがある、または保護されたファイルが削除された"; exit 1; }

  if [ -z "${JUDGE_IN_SPEC:-}" ] && sgit diff --no-ext-diff --no-textconv -z --name-only --no-renames "$base"...HEAD | grep -zqE '^(tools|guard|spec|[.]github)/'; then
    if [ "$root" != "$cwd_real" ] && ! sgit diff --no-ext-diff --no-textconv --no-renames --quiet "$base" HEAD -- guard spec/guard.test.sh spec/workflow.test.sh spec/harness-v2.test.mjs tools/harness-v2 tools/place-plugin-dlls.mjs .github/workflows .github/actions; then
      echo "judge: 信頼済み外ツリーの判定中に自己採点対象(guard/spec/harness-v2/.github)が変更されたため拒否"
      exit 1
    fi
    for s in spec/guard.test.sh spec/workflow.test.sh; do
      sgit cat-file -e "$base:$s" 2>/dev/null || continue
      out=$(JUDGE_IN_SPEC=1 bash "$s" 2>&1) || { grep -v '^ok' <<<"$out" | tail -n 20; echo "judge: ハーネスの変更がテストに通らない($s)"; exit 1; }
    done
  fi

  # 2) Worker-modified unit tests & mechanical accept command run LAST
  if [ -z "${JUDGE_IN_SPEC:-}" ]; then
    if [ "${#changed_amd[@]}" -gt 0 ] && printf '%s\0' "${changed_amd[@]}" | grep -zqE '^app/' && [ -d app/node_modules ]; then
      env PATH="${ACCEPT_PATH:-$PATH}" npm test --prefix app || { echo "judge: app の単体テストが失敗した"; exit 1; }
    fi
    if [ "${#changed_amd[@]}" -gt 0 ] && printf '%s\0' "${changed_amd[@]}" | grep -zqE '^lift/.*\.rs$' && [ -f lift/Cargo.toml ]; then
      env PATH="${ACCEPT_PATH:-$PATH}" cargo fmt --manifest-path lift/Cargo.toml --all -- --check || { echo "judge: rustfmt チェック(lift/Cargo.toml)が失敗した (cargo fmt --manifest-path lift/Cargo.toml --all を実行してください)"; exit 1; }
      if [ -f lift/crates/ss-interp/Cargo.toml ]; then
        env PATH="${ACCEPT_PATH:-$PATH}" cargo fmt --manifest-path lift/crates/ss-interp/Cargo.toml -- --check || { echo "judge: rustfmt チェック(lift/crates/ss-interp/Cargo.toml)が失敗した (cargo fmt --manifest-path lift/crates/ss-interp/Cargo.toml を実行してください)"; exit 1; }
      fi
    fi
    if [ "${#changed_amd[@]}" -gt 0 ] && printf '%s\0' "${changed_amd[@]}" | grep -zqE '^(lift/crates/ss-build/|lift/plugins/|lift/harness/seeds/|inputs/plugin-|tools/plugin-layout/)' && [ -f lift/Cargo.toml ]; then
      env PATH="${ACCEPT_PATH:-$PATH}" cargo test --locked --manifest-path lift/Cargo.toml -p ss-build || { echo "judge: ss-build の単体テストが失敗した"; exit 1; }
    fi
  fi

  cmd=$(grep -m1 '^accept: ' "$task" | cut -c9-)
  accept_report() {
    case "$1" in *boot.json*) ;; *) return 0 ;; esac
    if [ -z "${RUNNER_TEMP:-}" ] || [ ! -s "$RUNNER_TEMP/boot.json" ]; then echo "judge: 起動確認の結果が無い(boot-bundle の前ステップで失敗したか、boot-bundle が何も出力しなかった)"; return 0; fi
    local r
    if r=$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const e=typeof r.error==="string"?r.error.slice(0,300):r.error;const o={state:r.state,error:e,standIn:r.standIn,elapsedMs:r.elapsedMs};if(r.state!=="engine-idle"&&r.state!=="idle"&&Array.isArray(r.engineLog30)&&r.engineLog30.length>0)o.engineLog30=r.engineLog30.slice(-10).map((s)=>String(s).slice(0,200));console.log(JSON.stringify(o))' "$RUNNER_TEMP/boot.json" 2>/dev/null); then
      echo "judge: 起動確認の結果: $r"
    else
      echo "judge: 起動確認の結果が読めない: $(head -c 300 "$RUNNER_TEMP/boot.json" | tr '\n\r' '  ' | sed 's/ *$//')"
    fi
  }

  run_accept_pg() {
    local ap rc
    setsid env PATH="${ACCEPT_PATH:-$PATH}" bash -c "$1" 3>&- 2>&1 &
    ap=$!
    wait "$ap"
    rc=$?
    kill -KILL -- "-$ap" 2>/dev/null || true
    return "$rc"
  }

  if [ -n "$cmd" ]; then
    if [ -n "${RUNNER_TEMP:-}" ]; then rm -f "$RUNNER_TEMP/boot.json"; fi
    if [ -n "$accept_log" ]; then
      mkdir -p "$(dirname "$accept_log")"
      rm -f "$accept_log"
      exec 3>&1
      accept_out=$(set -o pipefail; run_accept_pg "$cmd" | tee /dev/fd/3 | tail -c 65536)
      accept_rc=$?
      exec 3>&-
      rm -f "$accept_log"
      printf 'accept_command: %s\n---\n%s\n---\naccept_exit_code: %s\n' "$cmd" "$accept_out" "$accept_rc" > "$accept_log"
      if [ "$accept_rc" -ne 0 ]; then
        accept_report "$cmd"
        echo "judge: 受け入れコマンドが失敗した"
        exit 1
      fi
    else
      run_accept_pg "$cmd" || { accept_report "$cmd"; echo "judge: 受け入れコマンドが失敗した"; exit 1; }
    fi
  elif [ -n "$accept_log" ]; then
    mkdir -p "$(dirname "$accept_log")"
    rm -f "$accept_log"
    printf 'accept_command: (none)\n---\n(no accept command in task file)\n---\naccept_exit_code: skipped\n' > "$accept_log"
  fi

  # 3) Post-accept integrity: lock to root-owned system PATH and reject HEAD, tracked-file, or .git tampering
  [ -n "${TRUSTED_SYS_PATH:-}" ] && export PATH="$TRUSTED_SYS_PATH"
  if [ -L .git ] || [ -L "$git_cfg" ] || [ -e "$git_common/info/grafts" ] || [ -e "$git_common/objects/info/alternates" ] || [ -d "$git_common/refs/replace" ]; then
    echo "judge: 受け入れコマンド実行中に .git 禁止ファイル(grafts/alternates/replace)が作られたため拒否"
    exit 1
  fi
  if [ "$(sgit rev-parse HEAD)" != "$pre_head" ]; then
    echo "judge: 受け入れコマンドまたはテスト実行中に HEAD が変更されたため拒否"
    exit 1
  fi
  if ! sgit diff --no-ext-diff --no-textconv --no-renames --quiet HEAD; then
    echo "judge: 受け入れコマンドまたはテスト実行中に追跡ファイルが変更されたため拒否"
    exit 1
  fi
  echo "judge: 通った"
}
main "$@"
