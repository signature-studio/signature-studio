#!/usr/bin/env bash
# tools/harness/run-worker-judge.sh BASE_REF TASK_SPEC_FILE TASK_ACCEPT_FILE OUT_DIR HEAD_REF
# Fail-fast mechanical judge inside worker VM (strictly from immutable $MAIN_SHA worktree).
# Validates accept spec via tools/harness/task-accept.mjs, runs diff-review.mjs --strict, and runs guard/judge.sh.
set -euo pipefail

main() {
  local base_ref=${1:?usage: run-worker-judge.sh BASE_REF TASK_SPEC_FILE TASK_ACCEPT_FILE OUT_DIR HEAD_REF}
  local task_spec=${2:?TASK_SPEC_FILE required}
  local task_accept=${3:?TASK_ACCEPT_FILE required}
  local out_dir=${4:?OUT_DIR required}
  local head_ref=${5:?HEAD_REF required}

  local script_dir root_dir git_common git_cfg expected_head accept_log judge_log review_log review_rc judge_rc issue_num gh_out
  gh_out="${TRUSTED_GITHUB_OUTPUT:-${GITHUB_OUTPUT:-}}"
  fail_judge() {
    echo "$1" >&2
    if [ -n "${out_dir:-}" ] && [[ "${issue_num:-}" =~ ^[1-9][0-9]*$ ]]; then
      mkdir -p "$out_dir"
      rm -f "$out_dir/meta.json"
      printf '{"issue":%s,"stage":"judge","judgeOk":false}\n' "$issue_num" > "$out_dir/meta.json"
    fi
    [ -n "$gh_out" ] && printf 'ok=false\n' >> "$gh_out" || true
    exit 0
  }

  [[ "$head_ref" =~ ^agent/issue-([1-9][0-9]*)$ ]] || fail_judge "run-worker-judge: HEAD_REF must match agent/issue-<N>: $head_ref"
  issue_num="${BASH_REMATCH[1]}"
  script_dir=$(cd "$(dirname "$0")" && pwd)
  root_dir=$(cd "$script_dir/../.." && pwd)

  local safe_node_opts=""
  if [[ "${NODE_OPTIONS:-}" =~ ^--max-old-space-size=[0-9]+$ ]]; then safe_node_opts="$NODE_OPTIONS"; fi
  unset BASH_ENV ENV NODE_OPTIONS GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_EXEC_PATH LD_PRELOAD
  [ -n "$safe_node_opts" ] && export NODE_OPTIONS="$safe_node_opts"
  export GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1
  export GIT_CONFIG_PARAMETERS="'diff.noprefix=false' 'diff.mnemonicPrefix=false' 'diff.renames=false' 'core.quotePath=false' 'core.fsmonitor=false' 'core.hooksPath=/dev/null' 'core.attributesFile=/dev/null'"

  CLEANUP_ROOT="$root_dir"
  cleanup_tm() {
    rm -rf "${RUNNER_TEMP:-/nonexistent}/trusted-node-bin"
    case "${CLEANUP_ROOT:-}" in "${RUNNER_TEMP:-/nonexistent}/trusted-main"*)
      PATH="${TRUSTED_SYS_PATH:-$PATH}" git worktree remove --force "$CLEANUP_ROOT" 2>/dev/null || rm -rf "$CLEANUP_ROOT"
      PATH="${TRUSTED_SYS_PATH:-$PATH}" git worktree prune 2>/dev/null || true ;;
    esac
  }
  trap cleanup_tm EXIT

  mkdir -p "$out_dir"
  accept_log="$out_dir/accept-output.txt"
  judge_log="$out_dir/judge.txt"
  review_log="$out_dir/diff-review.md"
  rm -rf "$accept_log" "$judge_log" "$review_log"

  git_common=$(git rev-parse --git-common-dir 2>/dev/null) || fail_judge "run-worker-judge: not a git repo"
  git_cfg="$git_common/config"
  if [ -L .git ] || [ -L "$git_cfg" ] || [ -e "$git_common/info/grafts" ] || [ -e "$git_common/objects/info/alternates" ] || [ -d "$git_common/refs/replace" ] || { [ -f "$git_cfg" ] && git config --no-includes --file "$git_cfg" --name-only --get-regexp '^(filter\.|include\.|includeIf\.|extensions\.worktreeConfig)' >/dev/null 2>&1; }; then
    fail_judge "run-worker-judge: forbidden local .git override or symlink"
  fi

  # HRN-04: Fail closed — every worker task MUST supply a non-empty, allowlisted accept command.
  if [ ! -f "$task_accept" ] || [ ! -s "$task_accept" ]; then
    fail_judge "run-worker-judge: missing or empty TASK_ACCEPT_FILE ($task_accept) (HRN-04 fail-closed)"
  fi
  local accept_cmd
  accept_cmd=$(grep -m1 '^accept: ' "$task_accept" | cut -c9- || true)
  if [ -z "$accept_cmd" ]; then
    fail_judge "run-worker-judge: TASK_ACCEPT_FILE lacks non-empty 'accept: <cmd>' line (HRN-04 fail-closed)"
  fi
  node "$script_dir/task-accept.mjs" --require-existing --repo-root "$PWD" --cmd "$accept_cmd" >/dev/null || \
    fail_judge "run-worker-judge: task accept command rejected by unified strict allowlist (HRN-04)"

  rm -f "$out_dir/meta.json"
  printf '{"issue":%s,"stage":"judge","judgeOk":false}\n' "$issue_num" > "$out_dir/meta.json"
  expected_head=$(git rev-parse HEAD)

  review_rc=0
  node "$script_dir/diff-review.mjs" \
    --base "$base_ref" --head "$expected_head" --head-ref "$head_ref" \
    --spec "$task_spec" --issue-body-file "$task_spec" --strict 2>&1 | tee "$review_log" || review_rc=$?
  [ "$review_rc" -eq 0 ] || fail_judge "run-worker-judge: diff-review rejected (rc=$review_rc)"

  # Fail-closed non-engine HRN-14 input-hash guard: worker.yml computes RESTORED_BUNDLE_KEY and restores
  # main's canonical engine bundle strictly for non-engine routes (LAYER != 'engine'). Regardless of
  # cache hit or miss (and even if LAYER is unset), require RESTORED_BUNDLE_KEY and fail closed before
  # app/dist auto-build and guard/judge.sh if HEAD modified any HRN-14 engine-bundle input
  # (bundle-cache-key.sh != RESTORED_BUNDLE_KEY). Engine routes (LAYER == 'engine') skip this guard so
  # worker-built bundles stay intact; authoritative bundle integrity is verified in fresh-VM PR CI (ci.yml).
  if [ "${LAYER:-}" != "engine" ]; then
    [ -n "${RESTORED_BUNDLE_KEY:-}" ] || \
      fail_judge "run-worker-judge: missing RESTORED_BUNDLE_KEY for non-engine route (fail-closed)"
    # Reject symlinks (git mode 120000 in HEAD or on-disk) under any HRN-14 engine-bundle input path,
    # since bundle-cache-key.sh enumerates regular files (`find -type f`) and would otherwise ignore them.
    local hrn14_link=""
    hrn14_link=$(
      git ls-tree -r "$expected_head" 2>/dev/null | awk '
        $1 == "120000" {
          p = $0; sub(/^[^\t]*\t/, "", p)
          if (p ~ /^(lift|ci|inputs|app\/scripts|app\/src\/bundle|tools\/external-inputs|tools\/plugin-layout)(\/|$)/ \
              || p ~ /^tools\/(installer-[^\/]+\.mjs|place-plugin-dlls\.mjs|harness\/(run-engine-[^\/]+\.sh|extract-[^\/]+\.sh|bundle-cache-key\.sh|verify-engine-bundle\.sh))$/ \
              || p ~ /^\.github\/(workflows\/ci\.yml|actions\/setup-engine-[^\/]+(\/|$))/) {
            print p; exit 0
          }
        }' || true
    )
    if [ -z "$hrn14_link" ]; then
      local p
      for p in app app/src tools tools/harness .github .github/workflows .github/actions \
        lift ci inputs app/scripts app/src/bundle tools/external-inputs tools/plugin-layout \
        .github/workflows/ci.yml tools/place-plugin-dlls.mjs \
        tools/harness/bundle-cache-key.sh tools/harness/verify-engine-bundle.sh \
        tools/installer-*.mjs .github/actions/setup-engine-* \
        tools/harness/run-engine-*.sh tools/harness/extract-*.sh; do
        [ -L "$p" ] && { hrn14_link="$p"; break; }
      done
    fi
    if [ -z "$hrn14_link" ]; then
      local d
      for d in lift ci inputs app/scripts app/src/bundle tools/external-inputs tools/plugin-layout .github/actions/setup-engine-*; do
        if [ -d "$d" ]; then
          hrn14_link=$(find "$d" \( -path 'lift/target' -o -path 'lift/out-app' -o -name node_modules -o -name .git \) -prune -o -type l -print -quit 2>/dev/null || true)
          [ -n "$hrn14_link" ] && break
        fi
      done
    fi
    if [ -n "$hrn14_link" ]; then
      rm -rf lift/out-app/bundle
      fail_judge "run-worker-judge: non-engine route contains symlink in HRN-14 engine-bundle input ($hrn14_link); failing closed"
    fi
    local cur_bundle_key
    cur_bundle_key=$(bash "$script_dir/bundle-cache-key.sh" --root "$PWD") || \
      fail_judge "run-worker-judge: failed to compute current bundle-cache-key"
    if [ "$cur_bundle_key" != "$RESTORED_BUNDLE_KEY" ]; then
      rm -rf lift/out-app/bundle
      fail_judge "run-worker-judge: non-engine route modified engine-bundle inputs (bundle-cache-key mismatch); failing closed"
    fi
  fi

  # Auto-build app/dist before E2E accept runs when missing or stale (worker.yml runs `npm ci --prefix app`
  # without build, so E2E accepts invoking tools/e2e/run.mjs directly otherwise fail immediately in wrangler).
  # Strictly L-138 compliant: zero explicit non-zero exit/return; failures record judgeOk=false via fail_judge.
  local invokes_e2e=0 accept_builds_app=0 cwd_rel="" seg="" seg_rest="$accept_cmd"
  while :; do
    if [[ "$seg_rest" == *"&&"* ]]; then
      seg="${seg_rest%%&&*}"
      seg_rest="${seg_rest#*&&}"
    else
      seg="$seg_rest"
      seg_rest=""
    fi
    seg="${seg#"${seg%%[![:space:]]*}"}"
    seg="${seg%"${seg##*[![:space:]]}"}"
    if [[ "$seg" =~ ^cd[[:space:]]+([^[:space:]]+)$ ]]; then
      cwd_rel="${BASH_REMATCH[1]}"
    elif [[ "$seg" =~ ^node[[:space:]]+(\./)?tools/e2e/run\.mjs([[:space:]]|$) ]] \
      || { [ "$cwd_rel" = "tools/e2e" ] && [[ "$seg" =~ ^node[[:space:]]+(\./)?run\.mjs([[:space:]]|$) ]]; }; then
      invokes_e2e=1
      break
    elif [[ "$seg" =~ ^npm[[:space:]]+((--prefix[[:space:]]+app|--prefix=app)[[:space:]]+run[[:space:]]+build|run[[:space:]]+(--prefix[[:space:]]+app|--prefix=app)[[:space:]]+build|run[[:space:]]+build[[:space:]]+(--prefix[[:space:]]+app|--prefix=app))([[:space:]]+--([[:space:]]|$)|$) ]]; then
      accept_builds_app=1
    fi
    [ -n "$seg_rest" ] || break
  done

  if [ "$invokes_e2e" -eq 1 ] && [ "$accept_builds_app" -eq 0 ] && [ -f app/package.json ] && [ ! -L app/package.json ]; then
    local build_reason=""
    if [ -L app/dist ] || [ ! -d app/dist ] || [ ! -f app/dist/index.html ]; then
      build_reason="app/dist missing"
    elif ! git diff --no-ext-diff --no-textconv --quiet "$base_ref"...HEAD -- app; then
      build_reason="app/ changed vs base"
    elif [ -n "$(git status --porcelain -- app)" ]; then
      build_reason="app/ has uncommitted changes"
    fi
    if [ -n "$build_reason" ]; then
      [ -L app/dist ] && rm -f app/dist || true
      printf 'run-worker-judge: auto-building app/dist (%s): npm --prefix app run build\n' "$build_reason" | tee -a "$judge_log"
      local build_rc=0
      env -u GITHUB_OUTPUT -u TRUSTED_GITHUB_OUTPUT PATH="${ACCEPT_PATH:-$PATH}" \
        npm --prefix app run build 2>&1 | tee -a "$judge_log" || build_rc=$?
      if [ "$build_rc" -ne 0 ]; then
        printf 'judge: app/dist auto-build failed (rc=%s)\n' "$build_rc" | tee -a "$judge_log"
        fail_judge "run-worker-judge: auto-build app/dist failed (rc=$build_rc)"
      fi
      if [ "$(git rev-parse HEAD)" != "$expected_head" ]; then
        fail_judge "run-worker-judge: HEAD changed during app/dist auto-build (expected $expected_head)"
      fi
    fi
  fi

  judge_rc=0
  env -u GITHUB_OUTPUT -u TRUSTED_GITHUB_OUTPUT \
    bash "$root_dir/guard/judge.sh" "$base_ref" "$task_accept" "$accept_log" 2>&1 | tee -a "$judge_log" || judge_rc=$?
  [ "$judge_rc" -eq 0 ] || fail_judge "run-worker-judge: guard/judge.sh failed (rc=$judge_rc)"

  [ -n "${TRUSTED_SYS_PATH:-}" ] && export PATH="$TRUSTED_SYS_PATH"
  rm -rf "${RUNNER_TEMP:-/nonexistent}/trusted-node-bin"
  if [ "$(git rev-parse HEAD)" != "$expected_head" ]; then
    fail_judge "run-worker-judge: HEAD changed during judge/accept (expected $expected_head)"
  fi

  rm -f "$out_dir/meta.json"
  printf '{"issue":%s,"stage":"judge","judgeOk":true}\n' "$issue_num" > "$out_dir/meta.json"
  [ -n "$gh_out" ] && printf 'ok=true\n' >> "$gh_out" || true
}

main "$@"
