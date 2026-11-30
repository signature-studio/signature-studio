#!/usr/bin/env bash
# guard/judge.sh BASE TASKFILE : Harness V2 pre-PR / task judge.
# Hardened against V1 loopholes:
# 0) Fails if BASE ref cannot be read.
# 1) Clean working tree + no [skip ci] / deploy-bypass markers in commits.
# 2) Uses --diff-filter=AMD (catches deleted tests/guards/OPFS invariants).
# 3) Blocks adding expectFail/expectStop suppressions inside gating smoke/regression suites.
# 4) Runs TASKFILE accept command UNLESS JUDGE_SKIP_REBUILD=1 (eliminates V1's duplicate 60-80m full WASM rebuild
#    because PR CI app-ci.yml / engine-build.yml is the single authoritative build + E2E gate).
# 5) Runs scan.sh + flags.sh on changed/deleted files, plus baseline app/fe-build unit tests when relevant.
# 6) Runs BASE's spec/guard.test.sh and spec/workflow.test.sh whenever harness files change (no recursion).
base=${1:?usage: guard/judge.sh BASE TASKFILE}; task=${2:?usage: guard/judge.sh BASE TASKFILE}
here=$(cd "$(dirname "$0")" && pwd)
changed_amd=$(git diff --name-only --diff-filter=AMD "$base"...HEAD) || { echo "judge: base の ref を読めない: $base"; exit 1; }
changed_am=$(git diff --name-only --diff-filter=AM "$base"...HEAD) || { echo "judge: base の ref を読めない: $base"; exit 1; }
if [ -n "$(git status --porcelain)" ]; then echo "judge: commit していない変更がある"; git status --short | head -20; exit 1; fi
if git log --format=%B "$base..HEAD" | grep -qiE 'skip ci|ci skip|no ci|skip actions|actions skip|NO_CI'; then echo "judge: commit の題名・本文に、deploy を止めるマーカー(skip ci など)がある"; exit 1; fi

# Block weakening gating smoke/regression scenarios with expectFail / expectStop
gating_patch=$(git diff --unified=0 --diff-filter=AM "$base"...HEAD -- tools/e2e/scenarios/smoke tools/e2e/scenarios/regression)
if printf '%s\n' "$gating_patch" | grep -qE '^\+[^+].*\b(expectFail|expectStop)[[:space:]]*:[[:space:]]*([^[:space:]n]|n[^u])'; then
  echo "judge: ゲートの E2E シナリオ(smoke/regression)に expectFail/expectStop を足すことは禁止"
  exit 1
fi

cmd=$(grep -m1 '^accept: ' "$task" | cut -c9-)
accept_report() {
  case "$1" in *boot.json*) ;; *) return 0 ;; esac
  if [ -z "${RUNNER_TEMP:-}" ] || [ ! -s "$RUNNER_TEMP/boot.json" ]; then echo "judge: 起動確認の結果が無い(boot-bundle の前ステップで失敗したか、boot-bundle が何も出力しなかった)"; return 0; fi
  local r
  if r=$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const e=typeof r.error==="string"?r.error.slice(0,300):r.error;console.log(JSON.stringify({state:r.state,error:e,standIn:r.standIn,elapsedMs:r.elapsedMs}))' "$RUNNER_TEMP/boot.json" 2>/dev/null); then
    echo "judge: 起動確認の結果: $r"
  else
    echo "judge: 起動確認の結果が読めない: $(head -c 300 "$RUNNER_TEMP/boot.json" | tr '\n\r' '  ' | sed 's/ *$//')"
  fi
}

if [ -f tools/place-plugin-dlls.mjs ]; then node tools/place-plugin-dlls.mjs || echo "judge: 作業ツリーに無い DLL がある、または配置できなかった(上の行。missing はソース元が無いもの、mismatch は sha256 が一致しないもの)"; fi
if [ -n "$cmd" ] && [ "${JUDGE_SKIP_REBUILD:-0}" != "1" ]; then
  if [ -n "${RUNNER_TEMP:-}" ]; then rm -f "$RUNNER_TEMP/boot.json"; fi
  bash -c "$cmd" || { accept_report "$cmd"; echo "judge: 受け入れコマンドが失敗した"; exit 1; }
fi

files=()
if [ -n "$changed_am" ]; then mapfile -t files <<<"$changed_am"; fi
if [ "${#files[@]}" -gt 0 ]; then bash "$here/scan.sh" "${files[@]}" || { echo "judge: 違反がある"; exit 1; }; fi
bash "$here/flags.sh" "$base" HEAD || { echo "judge: 製品に新しいフラグがある、または保護されたファイルが削除された"; exit 1; }

# Run baseline unit tests when product directories changed (when dependencies exist locally)
if [ -z "${JUDGE_IN_SPEC:-}" ]; then
  if printf '%s\n' "$changed_amd" | grep -qE '^app/' && [ -d app/node_modules ]; then
    npm test --prefix app || { echo "judge: app の単体テストが失敗した"; exit 1; }
  fi
  if printf '%s\n' "$changed_amd" | grep -qE '^lift/crates/fe-build/' && [ -f lift/Cargo.toml ]; then
    cargo test --locked --manifest-path lift/Cargo.toml -p fe-build || { echo "judge: fe-build の単体テストが失敗した"; exit 1; }
  fi
fi

harness=$(git diff --name-only --no-renames "$base"...HEAD | grep -E '^(tools|guard|spec|[.]github)/|^opencode[.]jsonc$' || true)
if [ -n "$harness" ] && [ -z "${JUDGE_IN_SPEC:-}" ]; then
  for s in spec/guard.test.sh spec/workflow.test.sh spec/driver.test.sh; do
    git cat-file -e "$base:$s" 2>/dev/null || continue
    out=$(JUDGE_IN_SPEC=1 bash "$s" 2>&1) || { grep -v '^ok' <<<"$out" | tail -n 20; echo "judge: ハーネスの変更がテストに通らない($s)"; exit 1; }
  done
fi
echo "judge: 通った"
