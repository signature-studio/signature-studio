#!/usr/bin/env bash
# spec/workflow.test.sh : Strict GitHub Workflow Policy & Harness V2 structural invariants.
# Verifies all 4 V2 workflows + 3 Composite Actions + actions.lock:
# - ZERO workflow_run, workflow_dispatch, workflow_call, schedule, or pull_request_target.
# - Branch/PR/Issues/Projects events ONLY.
# - 100% immutable SHA pinning via actions.lock + inherently-pinned $/.github/actions/*.
# - Inline production deploy in app-ci.yml & engine-build.yml (zero standalone deploy.yml).
# - Credential isolation in agent-v2.yml, Tier-1 E2E (smoke + regression), and guard/scan.sh clean.
set -u
workflow_only=0
for _arg in "$@"; do
  case "$_arg" in
    --workflow-only) workflow_only=1 ;;
    *) echo "workflow.test.sh: unknown option: $_arg" >&2; exit 2 ;;
  esac
done
unset _arg
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_PARAMETERS="'commit.gpgsign=false' 'tag.gpgSign=false'"
here=$(cd "$(dirname "$0")" && pwd); top=$here/..; fail=0; T=$(mktemp -d "$here/../.tmp-spec.XXXXXX")
trap 'rm -rf "$T"' EXIT
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $3, got $2"; fail=1; : > "$T/failed"; fi; }

WF=$top/.github/workflows
ACT=$top/.github/actions
REQUIRED=(engine-build.yml app-ci.yml agent-v2.yml pr-review.yml pm-triage.yml quarantine.yml)
REMOVED=(agent.yml e2e.yml e2e-full.yml deploy.yml quarantine-nightly.yml)
ACTIONS=(setup-r2 setup-opencode run-e2e run-perf-gate deploy-worker setup-dependabot-engine setup-engine-assets setup-engine-toolchain save-engine-caches setup-external-extra verify-dependabot-engine restore-engine-worker restore-external-extra setup-worker-e2e)
# C-09: Dynamically discover ALL workflows & composite actions so newly added files can never escape linting/policy gates
ALL_WF=()
for p in "$WF"/*.yml "$WF"/*.yaml; do
  [ -f "$p" ] || continue
  ALL_WF+=("$(basename "$p")")
done
ALL_ACT=()
for p in "$ACT"/*/action.yml "$ACT"/*/action.yaml; do
  [ -f "$p" ] || continue
  ALL_ACT+=("$(basename "$(dirname "$p")")")
done
ok "dynamic workflow discovery non-empty (C-09)" "$([ "${#ALL_WF[@]}" -ge "${#REQUIRED[@]}" ] && echo yes || echo no)" yes
ok "dynamic composite action discovery non-empty (C-09)" "$([ "${#ALL_ACT[@]}" -ge "${#ACTIONS[@]}" ] && echo yes || echo no)" yes
ok "deploy-lint default no-arg full scan passes (C-09)" "$(cd "$top" && bash guard/deploy-lint.sh >/dev/null 2>&1; echo $?)" 0

# 1. Presence of 4 Policy-compliant workflows & 3 Composite Actions; removal of legacy/policy-violating files
for f in "${REQUIRED[@]}"; do
  ok "workflow exists: $f" "$(test -f "$WF/$f" && echo yes || echo no)" yes
done
for f in "${REMOVED[@]}"; do
  ok "removed legacy/forbidden workflow: $f" "$(test ! -e "$WF/$f" && echo yes || echo no)" yes
done
for a in "${ACTIONS[@]}"; do
  ok "composite action exists: $a" "$(test -f "$ACT/$a/action.yml" && echo yes || echo no)" yes
done
ok "actions.lock exists" "$(test -f "$WF/actions.lock" && echo yes || echo no)" yes

# 2. Valid YAML + deploy-lint passes across all workflows & Composite Actions (PyYAML used in tests only)
PY=python3
"$PY" -c 'import yaml' >/dev/null 2>&1 || PY=/usr/bin/python3
pj() { "$PY" -c '
import sys, yaml, json
d = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
if isinstance(d, dict) and True in d: d["on"] = d.pop(True)
print(json.dumps(d, ensure_ascii=False))' "$1"; }

for f in "${ALL_WF[@]}"; do
  pj "$WF/$f" > "$T/$f.json" 2>"$T/$f.err"
  ok "valid YAML: $f" "$(test -s "$T/$f.json" && echo yes || echo no)" yes
  ok "deploy-lint passes: $f" "$(bash "$top/guard/deploy-lint.sh" "$WF/$f" >/dev/null 2>&1; echo $?)" 0
  # Strict Workflow Policy: ONLY Branch/PR/Issues/Projects events allowed (merge_group permitted ONLY in app-ci.yml & engine-build.yml)
  if [ "$f" = "app-ci.yml" ] || [ "$f" = "engine-build.yml" ]; then
    ok "workflow policy events only: $f" "$(jq -r '[.on | keys[] | select(IN("push","pull_request","merge_group","pull_request_review","issues","issue_comment","projects_v2_item") | not)] | length' "$T/$f.json")" 0
  else
    ok "workflow policy events only (no merge_group): $f" "$(jq -r '[.on | keys[] | select(IN("push","pull_request","pull_request_review","issues","issue_comment","projects_v2_item") | not)] | length' "$T/$f.json")" 0
  fi
done

for a in "${ALL_ACT[@]}"; do
  act_file="$ACT/$a/action.yml"
  [ -f "$act_file" ] || act_file="$ACT/$a/action.yaml"
  pj "$act_file" > "$T/act-$a.json" 2>"$T/act-$a.err"
  ok "valid YAML composite action: $a" "$(test -s "$T/act-$a.json" && echo yes || echo no)" yes
  ok "composite action uses: composite: $a" "$(jq -r '.runs.using' "$T/act-$a.json")" composite
  ok "deploy-lint passes composite action: $a" "$(bash "$top/guard/deploy-lint.sh" "$act_file" >/dev/null 2>&1; echo $?)" 0
  ok "composite action has zero $/ references: $a" "$(jq -r '[.runs.steps[] | select((.uses // "") | startswith("$/"))] | length' "$T/act-$a.json")" 0
done

# 3. actions.lock covers exact 6 workflows & pins every dependency to 40-char SHA
pj "$WF/actions.lock" > "$T/actions.lock.json"
ok "actions.lock tracks exact 6 workflows" \
  "$(jq -c '.workflows | keys | sort' "$T/actions.lock.json")" \
  '[".github/workflows/agent-v2.yml",".github/workflows/app-ci.yml",".github/workflows/engine-build.yml",".github/workflows/pm-triage.yml",".github/workflows/pr-review.yml",".github/workflows/quarantine.yml"]'
ok "actions.lock pins every dep to 40-char sha1" \
  "$(jq -r '[.dependencies | to_entries[] | select((.value.commit // "") | test("^sha1-[0-9a-f]{40}$") | not)] | length' "$T/actions.lock.json")" 0
if gh actions-lock --version >/dev/null 2>&1; then
  ok "gh actions-lock --verify-local valid with zero findings" \
    "$(cd "$top" && gh actions-lock --verify-local --json=valid,findings 2>/dev/null | jq -r '(.valid == true) and ((.findings | length) == 0)')" true
fi
ok "actions.lock covers 100% of external uses: in workflows & composite actions" "$("$PY" -c '
import glob, os, re, sys, yaml
top = sys.argv[1]
lock = yaml.safe_load(open(os.path.join(top, ".github/workflows/actions.lock"), encoding="utf-8"))
wf_map = lock.get("workflows") or {}
deps = lock.get("dependencies") or {}
norm = lambda r: re.sub(r"^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/[^@]+(@.+)$", r"\1\2", r)
def uses_in(p):
    d = yaml.safe_load(open(p, encoding="utf-8")) or {}
    out = [str(s["uses"]).strip() for j in (d.get("jobs") or {}).values() for s in (j.get("steps") or []) if s.get("uses")]
    out += [str(s["uses"]).strip() for s in ((d.get("runs") or {}).get("steps") or []) if s.get("uses")]
    return out
acts = {f"$/.github/actions/{os.path.basename(os.path.dirname(p))}": uses_in(p) for p in glob.glob(os.path.join(top, ".github/actions/*/action.yml"))}
bad = []
for wf in sorted(glob.glob(os.path.join(top, ".github/workflows/*.yml"))):
    rel = os.path.relpath(wf, top)
    locked = set(wf_map.get(rel) or [])
    for raw in uses_in(wf):
        refs = acts.get(raw) if raw.startswith("$/") else [raw]
        if refs is None:
            bad.append(f"{rel}: missing composite {raw}"); continue
        for r in refs:
            n = norm(r)
            if n not in locked or n not in deps:
                bad.append(f"{rel}: {n}")
if bad: print("\n".join(bad), file=sys.stderr)
print(len(bad))
' "$top")" 0

# 4. Guard scan passes across all workflows, actions.lock, composite actions, guards, harness-v2, docs
ok "guard/scan.sh clean across Harness V2" "$(cd "$top" && bash guard/scan.sh .github/workflows/*.yml .github/workflows/actions.lock .github/actions/*/action.yml guard/*.sh tools/harness-v2/* tools/harness-v2/.textlintrc.json AGENTS.md docs/HARNESS_V2.md pm-work/AGENTS.md pm-work/README.md pm-work/ledger/instructions.tsv >/dev/null 2>&1; echo $?)" 0

# 5. Security isolation in agent-v2.yml: worker has ZERO GH_APP_* secrets, ZERO push to main, L-113 2-model policy
AJ=$T/agent-v2.yml.json
ok "agent-v2: jobs are select-and-route, worker, open-pr, diff-review, report" \
  "$(jq -r '.jobs | keys | sort | join(",")' "$AJ")" "diff-review,open-pr,report,select-and-route,worker"
ok "agent-v2: worker has ZERO GH_APP_ secrets or botid" \
  "$(jq -r '.jobs.worker | tostring | test("GH_APP_|botid|mint-app-token")' "$AJ")" false
ok "agent-v2: worker has contents:read only" \
  "$(jq -r '.jobs.worker.permissions.contents' "$AJ")" read
ok "agent-v2: worker has ZERO R2_ARTIFACT_ secrets, ZERO job-level AWS creds, ZERO cache/save, and isolated opencode run" \
  "$(jq -r '[(.jobs.worker | tostring | test("R2_ARTIFACT_|r2-art|runs-on/cache@|runs-on/cache/save") | not), ((.jobs.worker.env // {}) | tostring | test("AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|R2_") | not), ([.jobs.worker.steps[] | select((.run // "") | contains("opencode run")) | ((.env // {}) | tostring | test("AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|R2_|GH_APP_") | not)] | (length == 1) and all), ([.jobs.worker.steps[] | select(.uses == "$/.github/actions/restore-engine-worker") | (.if == "steps.prep.outputs.layer == '\''engine'\''") and ((.with | keys | sort) == ["r2-key-id","r2-secret-key"]) and (.with["r2-key-id"] == "${{ secrets.R2_CACHE_ASSETS_ACCESS_KEY_ID }}") and (.with["r2-secret-key"] == "${{ secrets.R2_CACHE_ASSETS_SECRET_ACCESS_KEY }}")] | (length == 1) and all)] | all' "$AJ")" true
ok "restore-engine-worker: strictly read-only runs-on/cache/restore@v5.0.7 (11 caches, zero save/R2_ARTIFACT_/GH_APP_, OIDC-scrubbed lock-keys + wasm-tc verify + rustfmt/clippy)" \
  "$(jq -r '[(. | tostring | test("R2_ARTIFACT_|r2-art|GH_APP_|GH_REVIEW_APP_|APP_PRIVATE_KEY|botid|mint-app-token|runs-on/cache@|runs-on/cache/save|aws[[:space:]]+s3") | not), ((.inputs | keys | sort) == ["r2-key-id","r2-secret-key"]), ([.runs.steps[] | select(.uses != null) | .uses == "runs-on/cache/restore@v5.0.7"] | (length == 11) and all), ([.runs.steps[] | select(.run != null) | ((.env // {}) | length == 0) and (.run | contains("ACTIONS_ID_TOKEN_REQUEST_TOKEN") and contains("ACTIONS_ID_TOKEN_REQUEST_URL"))] | (length == 2) and all), ([.runs.steps[] | select(.id == "lock-keys") | (.run | contains("tools/harness-v2/run-engine-assets.sh --keys"))] | (length == 1) and all), ([.runs.steps[] | select(.run != null and .id != "lock-keys") | (.run | contains("wasm32-unknown-unknown") and contains("rustup component add rustfmt clippy") and contains("GITHUB_PATH") and contains("clang++") and contains("wasm-ld") and contains("wasi-sysroot/include/c++/v1") and contains("lib/clang"))] | (length == 1) and all)] | all' "$T/act-restore-engine-worker.json")" true
ok "restore-engine-worker: all 11 (path, key, restore-keys) tuples match engine-build.yml, setup-engine-toolchain & setup-engine-assets (exact-key only on install trees)" \
  "$(jq -s -r '
    .[0] as $rew | .[1] as $eb | .[2] as $sea | .[3] as $set |
    ([($eb.jobs["build-engine"].steps[] | select(.uses == "runs-on/cache@v5.0.7")), ($sea.runs.steps[] | select(.uses == "runs-on/cache@v5.0.7" or .uses == "runs-on/cache/restore@v5.0.7")), ($set.runs.steps[] | select(.uses == "runs-on/cache@v5.0.7" or .uses == "runs-on/cache/restore@v5.0.7"))] | map({path: .with.path, key: .with.key, restoreKeys: (.with["restore-keys"] // null)})) as $prod |
    (
      ([$rew.runs.steps[] | select(.uses == "runs-on/cache/restore@v5.0.7") | {path: .with.path, key: .with.key, restoreKeys: (.with["restore-keys"] // null)} as $p | ($prod | index($p) != null)] | (length == 11) and all) and
      ([$rew.runs.steps[] | select(.uses == "runs-on/cache/restore@v5.0.7") | select((.with.path | IN("lift/out-app/host","lift/out-app/host-extra/resources","lift/out-app/host-extra/plugins","lift/out-app/external","${{ runner.temp }}/wasm-tc"))) | (.with["restore-keys"] // null) == null] | (length == 5) and all)
    )
  ' "$T/act-restore-engine-worker.json" "$T/engine-build.yml.json" "$T/act-setup-engine-assets.json" "$T/act-setup-engine-toolchain.json")" true
ok "restore-engine-worker: subpath runs-on/cache/restore@v5.0.7 normalizes to SHA-pinned runs-on/cache@v5.0.7 in actions.lock for agent-v2.yml" \
  "$(jq -r '[((.workflows[".github/workflows/agent-v2.yml"] // []) | index("runs-on/cache@v5.0.7") != null), ((.dependencies["runs-on/cache@v5.0.7"].commit // "") | test("^sha1-[0-9a-f]{40}$"))] | all' "$T/actions.lock.json")" true
ok "agent-v2: worker restores engine caches on main BEFORE branch prep and exact-key engine-bundle AFTER" \
  "$(jq -r '.jobs.worker.steps as $s | ($s | map(.id == "prep") | index(true)) as $p | ($s | map(.uses == "$/.github/actions/restore-engine-worker") | index(true)) as $r | ($s | map((.run // "") | contains("tools/harness-v2/prepare-worker-branch.sh")) | index(true)) as $b | ($s | map((.uses == "runs-on/cache/restore@v5.0.7") and (.with.path == "lift/out-app/bundle")) | index(true)) as $eb | ($p != null and $r != null and $b != null and $eb != null and $p < $r and $r < $b and $b < $eb and (($s[$p].run | test("git\\s+(checkout|merge)")) | not) and ($s[$p].run | contains("resolve-base-branch.mjs")) and ($s[$b].env.MAIN_SHA == "${{ steps.prep.outputs.main_sha }}") and ($s[$b].run | contains("git worktree add --detach \"$tm\" \"$MAIN_SHA\"") and contains("trap cleanup EXIT") and contains("bash \"$tm/tools/harness-v2/prepare-worker-branch.sh\"")))' "$AJ")" true
ok "agent-v2: prepare-worker-branch.sh sets git identity, uses trusted model-router, preserves prior-attempt, uses ephemeral fetch" "$(
  pwb="$top/tools/harness-v2/prepare-worker-branch.sh"
  nc=$(grep -vE '^[[:space:]]*#' "$pwb")
  all_ok=true
  for pat in \
    'git config user\.name' \
    'git config user\.email' \
    'git config commit\.gpgsign false' \
    'refs/harness/prior-attempt' \
    'git show refs/harness/prior-attempt:<path>' \
    'node "\$script_dir/model-router\.mjs"' \
    'credential\.helper=.*gh auth git-credential'; do
    printf '%s\n' "$nc" | grep -qE "$pat" || { all_ok=false; break; }
  done
  printf '%s\n' "$nc" | grep -qE 'node[[:space:]]+tools/harness-v2/model-router\.mjs' && all_ok=false
  echo "$all_ok"
)" true
ok "agent-v2: open-pr pushes ONLY to agent/issue- branch (never HEAD:main)" \
  "$(grep -cE 'git push[^#]*(HEAD:main|origin[[:space:]]+main)' "$WF/agent-v2.yml")" 0
ok "agent-v2: open-pr avoids redundant --base edit after push (edits title/body before push when base unchanged, --base only on create or base change)" \
  "$(jq -r '[.jobs["open-pr"].steps[] | (.run // "") | select(contains("git push")) | (index("number,baseRefName,isCrossRepository") != null) and (index("if [ -n \"$existing\" ] && [ \"$cur_base\" = \"$BASE_BRANCH\" ]; then gh pr edit \"$existing\" --repo \"$GH_REPO\" --title \"$title\" --body-file \"$RUNNER_TEMP/pr-body.md\"; fi") != null) and (index("if [ -n \"$existing\" ] && [ \"$cur_base\" = \"$BASE_BRANCH\" ]") < index("git push")) and (index("git push") < index("elif [ \"$cur_base\" != \"$BASE_BRANCH\" ]; then gh pr edit \"$existing\" --repo \"$GH_REPO\" --base \"$BASE_BRANCH\""))] | (length == 1) and all' "$AJ")" true
ok "agent-v2 & agent-policy: document 45m OIDC turn budget and empirical verification on current HEAD" \
  "$(jq -r '[.jobs.worker.steps[] | select(.id == "agent") | (.run | contains("60m") and contains("45m") and contains("pm-work/findings/*") and contains("current HEAD"))] | (length == 1) and all' "$AJ")/$(grep -c '45-Minute Commit Cap' "$top/tools/harness-v2/agent-policy.md")/$(grep -c 'restore-engine-worker' "$top/tools/harness-v2/agent-policy.md")" "true/1/1"
ok "agent-v2: open-pr blocks .github/(workflows|actions)/ changes (-z | grep -zqE) before git commit/push" \
  "$(jq -r '[.jobs["open-pr"].steps[] | (.run // "") | select(contains("git push")) | (index("git diff --cached --no-renames --name-only -z") != null) and (index("grep -zqE") != null) and (index(".github/(workflows|actions)/") != null) and (index("exit 1") != null) and (index("git commit") != null) and (index("git diff --cached --no-renames --name-only -z") < index("grep -zqE")) and (index("grep -zqE") < index(".github/(workflows|actions)/")) and (index(".github/(workflows|actions)/") < index("exit 1")) and (index("exit 1") < index("git commit")) and (index("git commit") < index("git push")) and test("git\\s+diff\\s+--cached\\s+--no-renames\\s+--name-only\\s+-z\\s*\\|\\s*grep\\s+-zqE\\s+'\''\\^\\\\\\.github/\\(workflows\\|actions\\)/'\''")] | (length == 1) and all' "$AJ")" true
ok "agent-v2: open-pr -z | grep -zqE guard blocks UTF-8, quoted, tab, and renamed paths while allowing benign UTF-8" "$(
  R=$T/open-pr-guard; git init -q -b main "$R"
  git -C "$R" config user.name t && git -C "$R" config user.email t@e && git -C "$R" config commit.gpgsign false && git -C "$R" config tag.gpgSign false
  echo ok > "$R/ok.txt" && git -C "$R" add -A && git -C "$R" commit --no-gpg-sign -q -m base
  res=""
  for p in '.github/workflows/テスト.yml' '.github/actions/テスト/action.yml' '.github/workflows/"evil".yml' $'.github/workflows/a\tb.yml' 'app/src/テスト.ts'; do
    git -C "$R" reset -q --hard HEAD && git -C "$R" clean -fdq
    mkdir -p "$R/$(dirname "$p")" && echo x > "$R/$p" && git -C "$R" add -A
    git -C "$R" diff --cached --no-renames --name-only -z | grep -zqE '^\.github/(workflows|actions)/' && res="${res}B" || res="${res}A"
  done
  git -C "$R" reset -q --hard HEAD && git -C "$R" clean -fdq
  mkdir -p "$R/.github/workflows" && git -C "$R" mv ok.txt '.github/workflows/テスト.yml'
  git -C "$R" diff --cached --no-renames --name-only -z | grep -zqE '^\.github/(workflows|actions)/' && res="${res}B" || res="${res}A"
  echo "$res"
)" "BBBBAB"
ok "agent-v2 & judge.sh: zero JUDGE_SKIP_REBUILD bypasses (mechanical accept enforced)" \
  "$(grep -c 'JUDGE_SKIP_REBUILD' "$WF/agent-v2.yml" "$top/guard/judge.sh" | awk -F: '{s+=$2} END{print s+0}')" 0
ok "agent-v2: worker isolates opencode & locks post-opencode steps, open-pr re-verifies base, diff-review fails closed" \
  "$(jq -r '[([.jobs.worker.steps[] | select(.id == "prep") | (.run | contains("main_sha=$(git rev-parse origin/main)") and contains("node_sha=$(sha256sum") and (contains("title.txt") | not) and contains("awk '\''{ gsub(/\\r/, \"\"); if ($0 ~ /^```accept[ \\t]*$/) f = 1 } END { exit !f }'\''") and (contains("tr -d '\''\\r'\''") | not) and (test("task-accept\\.mjs[^\\n]*\\|\\|") | not))] | (length == 1) and all), ([.jobs.worker.steps[] | select((.run // "") | contains("opencode run")) | (.run | contains("before_sha=$(git rev-parse HEAD)") and contains("setsid env -u GITHUB_ENV -u GITHUB_PATH opencode run") and contains("kill -KILL -- \"-$op\"") and contains("> \"$GITHUB_ENV\"") and contains(": > \"$GITHUB_PATH\"") and contains("exec env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL -u ACTIONS_RUNTIME_TOKEN") and contains("export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin") and contains("\"$HOME/.opencode/bin\"") and contains("GIT_NO_REPLACE_OBJECTS=1") and contains("head_now=$(") and contains(") || exit 1") and contains("\"$head_now\" = \"$before_sha\""))] | (length == 1) and all), ([.jobs.worker.steps[] | select((.run // "") | contains("tools/harness-v2/run-worker-judge.sh")) | (.env.BASH_ENV == "") and (.env.BASE_SHA == "${{ steps.branch.outputs.base_sha }}") and (.env.MAIN_SHA == "${{ steps.prep.outputs.main_sha }}") and (.env.ACCEPT_B64 == "${{ steps.prep.outputs.accept_b64 }}") and (.env.NODE_BIN == "${{ steps.prep.outputs.node_bin }}") and (.env.NODE_SHA == "${{ steps.prep.outputs.node_sha }}") and (.env.GH_TOKEN == "${{ github.token }}") and (.run | contains("export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin") and contains("sha256sum \"$NODE_BIN\"") and contains("= \"$NODE_SHA\" ] || exit 1") and contains("TRUSTED_SYS_PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin") and contains("gh api \"repos/$GH_REPO/issues/$ISSUE\"") and contains("issue-spec-verified.md") and contains(".git/refs/replace") and contains(".git/info/grafts") and contains("GIT_NO_REPLACE_OBJECTS=1") and contains("-c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null worktree add --detach \"$tm\" \"$MAIN_SHA\"") and contains("exec env -u ACTIONS_RUNTIME_TOKEN") and contains("bash \"$tm/tools/harness-v2/run-worker-judge.sh\""))] | (length == 1) and all), ([.jobs.worker.steps[] | select((.run // "") | contains("pr.patch")) | (.env.BASH_ENV == "") and (.run | contains("export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin") and contains("GIT_NO_REPLACE_OBJECTS=1") and contains(".git/refs/replace") and contains("--no-ext-diff --no-textconv --no-renames"))] | (length == 1) and all), ([.jobs.worker.steps[] | select((.run // "") | contains("--redact")) | (.env.BASH_ENV == "") and (.run | contains("export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin") and contains("accept-output.txt") and contains("judge.txt") and contains(".git/refs/replace") and contains("GIT_NO_REPLACE_OBJECTS=1"))] | (length == 1) and all), (.jobs["open-pr"].steps as $os | ($os | map((.run // "") | contains("tools/harness-v2/format-pr-body.sh")) | index(true)) as $fm | ($os | map((.run // "") | contains("git push")) | index(true)) as $gp | ($fm != null and $gp != null and $fm < $gp and (($os[$fm].env // {}) | tostring | test("APP_|GH_APP_|PRIVATE_KEY") | not) and ($os[$fm].run | contains("base_branch=$(cat \"$RUNNER_TEMP/in/base-branch.txt\")") and (contains("|| echo main") | not)) and ($os[$gp].run | contains("resolve-base-branch.mjs") and contains("gh api \"repos/$GH_REPO/issues/$ISSUE\"") and (contains("title.txt") | not) and contains("isCrossRepository == false") and contains("--base \"$BASE_BRANCH\"") and contains("--body-file") and contains("git merge-base --is-ancestor")))), (.jobs["open-pr"].steps[0].with.ref == "main"), ([.jobs["diff-review"].steps[] | select(.id == "review") | (.run | contains("isCrossRepository == false") and (contains("// \"main\"") | not) and contains("--base \"origin/$base_branch\"") and contains("--head-ref \"$branch\"") and contains("--issue-body-file"))] | (length == 1) and all), ([.jobs["diff-review"].steps[] | select((.run // "") | contains("gh pr comment")) | (.run | contains("isCrossRepository == false"))] | (length == 1) and all)] | all' "$AJ")" true
ok "run-worker-judge.sh invokes judge.sh & diff-review.mjs strictly via trusted \$0 dir" \
  "$(nc=$(grep -vE '^[[:space:]]*#' "$top/tools/harness-v2/run-worker-judge.sh"); printf '%s\n' "$nc" | grep -qF 'bash "$root_dir/guard/judge.sh"' && printf '%s\n' "$nc" | grep -qF 'node "$script_dir/diff-review.mjs"' && ! printf '%s\n' "$nc" | grep -qE 'bash[[:space:]]+guard/judge\.sh|node[[:space:]]+tools/harness-v2/diff-review\.mjs' && echo true || echo false)" true
ok "agent-v2: diff-review runs immutable main checkout with persist-credentials=false" \
  "$(jq -r '[(.jobs["diff-review"].steps[0].with.ref == "main"), (.jobs["diff-review"].steps[0].with["persist-credentials"] == false)] | all' "$AJ")" true
ok "agent-v2: diff-review isolates APP_ secrets from job env & npm install --ignore-scripts step" \
  "$(jq -r '[((.jobs["diff-review"].env // {}) | tostring | test("APP_|GH_APP_|PRIVATE_KEY") | not), ([.jobs["diff-review"].steps[] | select((.run // "") | test("npm\\b.*\\binstall")) | ((.env // {}) | tostring | test("APP_|GH_APP_|PRIVATE_KEY|github\\.token|GITHUB_TOKEN") | not) and ((.run // "") | contains("--ignore-scripts"))] | all), ([.jobs["diff-review"].steps[] | select((.run // "") | test("gh\\s+pr\\s+comment")) | ((tostring | contains("secrets.GH_APP_PEM")) and ((.run // "") | contains("mint-app-token.sh")))] | (length == 1) and all)] | all' "$AJ")" true
ok "agent-v2: diff-review & worker branch fetch pass ephemeral credentials under persist-credentials=false" \
  "$(jq -r '([.jobs["diff-review"].steps[] | select((.run // "") | test("\\bgit\\b.*\\bfetch\\b")) | ((.env.GH_TOKEN // "") != "" and ((.run // "") | test("credential\\.helper=.*gh auth git-credential|http\\.[^\\n]*\\.extraheader=")))] | (length >= 1) and all) and ([.jobs.worker.steps[] | select((.run // "") | contains("tools/harness-v2/prepare-worker-branch.sh")) | ((.env.GH_TOKEN // "") != "")] | (length == 1) and all)' "$AJ")" true
ok "agent-v2: Project-driven issue_comment trigger only (zero ready/pm-hold/running/failed labels or /retry)" \
  "$(jq -r '[(.on | keys) == ["issue_comment"], (.jobs | tostring | test("--(add|remove)-label|/retry") | not)] | all' "$AJ")" true

# 5b. Security isolation & tamper-resistance in pr-review.yml, pm-triage.yml, and auto-merge wiring across all 3 PR workflows
PRJ=$T/pr-review.yml.json
PMJ=$T/pm-triage.yml.json
ok "pr-review: llm-review has ZERO GH_APP_/botid/mint-app-token, read-only GitHub perms + job id-token:write, immutable origin/main trusted-main, isolated opencode run" \
  "$(jq -r '[(.jobs["llm-review"] | tostring | test("GH_APP_|APP_|botid|mint-app-token") | not), (.jobs["llm-review"].permissions.contents == "read"), (.jobs["llm-review"].permissions["id-token"] == "write"), ((.jobs["llm-review"].permissions | to_entries | map(select(.key != "id-token" and .value == "write")) | length) == 0), (.jobs["llm-review"].env.GH_TOKEN == null), ([.jobs["llm-review"].steps[] | select((.run // "") | contains("opencode run")) | (.env.GH_TOKEN == null) and ((.run // "") | contains("write-readonly-config") and contains(".local/share/opencode"))] | (length == 1) and all), ([.jobs["llm-review"].steps[] | .run // ""] | join("\n") | contains("git worktree add --detach \"$RUNNER_TEMP/trusted-main\" \"origin/main\"") and (contains("trusted-main\" \"origin/$BASE_REF\"") | not) and contains("trusted-main/AGENTS.md") and contains("trusted-main/tools/harness-v2/llm-review.mjs") and contains("refs/heads/$BASE_REF:refs/remotes/origin/$BASE_REF") and contains("origin/$BASE_REF...FETCH_HEAD"))] | all' "$PRJ")" true
ok "pr-review: on.pull_request.branches includes main and agent/issue-* for stacked PR reviews" \
  "$(jq -c '.on.pull_request.branches | sort' "$PRJ")" '["agent/issue-*","main"]'
ok "pr-review: submit-review runs isolated after llm-review with ZERO checkout, direct Node.js Reviewer App token minting (zero botid), and gates auto-merge" \
  "$(jq -r '[((.jobs["submit-review"].needs == "llm-review") or ((.jobs["submit-review"].needs // []) | index("llm-review") != null)), (.jobs["submit-review"].permissions.contents == "read"), ([.jobs["submit-review"].steps[] | select((.uses // "") | startswith("actions/checkout@"))] | length == 0), (.jobs["submit-review"] | tostring | contains("secrets.GH_REVIEW_APP_PEM")), (.jobs["submit-review"] | tostring | test("github\\.token|GITHUB_TOKEN|botid") | not), (.jobs["submit-review"] | tostring | contains("node:crypto") and contains("/app/installations/") and contains("access_tokens") and contains("hosts.yml")), ((.jobs["auto-merge"].needs | index("llm-review") != null) and (.jobs["auto-merge"].needs | index("submit-review") != null))] | all' "$PRJ")" true
ok "pr-review: llm-review exposes outputs.parsed, uploads review-out before failing on non-APPROVE, and submit-review gates on !cancelled() && parsed == true" \
  "$(jq -r '[(.jobs["llm-review"].outputs.parsed == "${{ steps.parse.outputs.parsed }}"), (.jobs["llm-review"].steps | (map(.id == "parse") | index(true)) as $p | (map((.uses // "") | startswith("actions/upload-artifact@")) | index(true)) as $u | (map((.run // "") | contains("jq -r .verdict") and contains("APPROVE")) | index(true)) as $g | ($p != null and $u != null and $g != null and $p < $u and $u < $g and (.[$p].run | contains("parsed=true") and contains("GITHUB_OUTPUT")))), ((.jobs["submit-review"].if // "") | contains("!cancelled()") and contains("needs.llm-review.outputs.parsed == '\''true'\''"))] | all' "$PRJ")" true
ok "pr-review: upload-artifact enables overwrite and submit-review pins review to resolved HEAD_SHA via commit_id" \
  "$(jq -r '[([.jobs["llm-review"].steps[] | select((.uses // "") | startswith("actions/upload-artifact@")) | .with.overwrite == true] | (length >= 1) and all), ((.jobs.resolve.outputs.head_sha // "") != "" and (.jobs["submit-review"].env.HEAD_SHA // "") == "${{ needs.resolve.outputs.head_sha }}" and (.jobs["submit-review"].env.PR_NUMBER // "") == "${{ needs.resolve.outputs.pr_number }}" and ([.jobs["submit-review"].steps[] | .run // ""] | join("\n") | contains("commit_id") and contains("/reviews")))] | all' "$PRJ")" true
ok "pr-review: llm-review verifies FETCH_HEAD == HEAD_SHA, wires prepare-chunks + chunk loop + merge-chunks, uploads !cancelled(), and separates Dependabot/recheck concurrency" \
  "$(jq -r '[(.jobs["llm-review"].steps[0].with.ref == "main"), (.jobs["llm-review"]["timeout-minutes"] == 45), ([.jobs["llm-review"].steps[] | select((.uses // "") | startswith("actions/upload-artifact@")) | ((.if // "") | contains("!cancelled()"))] | (length >= 1) and all), (.concurrency.group | contains("noop-") and contains("dependabot[bot]")), ((.jobs.resolve.if // "") | contains("pull_request.user.login != '\''dependabot[bot]'\''")), ([.jobs["llm-review"].steps[] | .run // ""] | join("\n") | contains("git rev-parse FETCH_HEAD") and contains("prepare-chunks") and contains("--chunk ") and contains("parse --diff-file \"$chunk_file\"") and contains("merge-chunks"))] | all' "$PRJ")" true
ok "L-110 Dependabot Option A: pr-review, app-ci, engine-build isolate untrusted checkouts (zero secrets, main Tier-0/gates/E2E/Perf)" \
  "$(jq -s -r '
    .[0] as $pr | .[1] as $ac | .[2] as $eb |
    [
      ([ $pr, $ac, $eb ] | all(
        ((.on | keys) | index("issue_comment") != null) and
        ((."run-name" // "") | contains("PR #") and contains("oc-bridge-for-signature-studio[bot]") and contains("github.event.comment.body")) and
        (([.jobs[] | .name // empty] | length) == ([.jobs[] | .name // empty] | unique | length))
      )),
      (($pr.jobs.resolve.if // "") | contains("oc-bridge-for-signature-studio[bot]") and contains("<!-- project-bridge:dependabot:")),
      ([$pr.jobs.resolve.steps[], $ac.jobs["tier0-fast"].steps[], $eb.jobs["resolve-dependabot"].steps[]] | map(select((.run // "") | contains("dependabot-pr.mjs resolve"))) | (length == 3) and all(((.run // "") | contains("run-dependabot-tier0.sh") | not) and ((.env.GH_TOKEN // "") | contains("github.token")) and ((.env.GH_REPO // "") == "${{ github.repository }}") and ((.run // "") | contains("dependabot-pr.mjs resolve \"$GITHUB_EVENT_PATH\"")))),
      ([$pr.jobs.resolve.steps[], $pr.jobs["llm-review"].steps[], $pr.jobs["auto-merge"].steps[], $ac.jobs["tier0-fast"].steps[], $ac.jobs["tier1-e2e"].steps[], $ac.jobs["perf-gate"].steps[], $ac.jobs["auto-merge"].steps[], $eb.jobs["resolve-dependabot"].steps[], $eb.jobs["build-dependabot-engine"].steps[], $eb.jobs["bundle-dependabot-engine"].steps[], $eb.jobs["verify-dependabot-engine"].steps[], $eb.jobs["e2e-tier1"].steps[], $eb.jobs["perf-gate"].steps[], $eb.jobs["auto-merge"].steps[]] | map(select((.uses // "") | startswith("actions/checkout@"))) | (length == 15) and all(.with["persist-credentials"] == false)),
      ($ac.jobs["resolve-dependabot"] == null),
      (($ac.jobs["tier0-fast"].if // "") | contains("oc-bridge-for-signature-studio[bot]") and contains("<!-- project-bridge:dependabot:run ")),
      (($ac.jobs["tier0-fast"].steps[0].with.ref // "") | contains("'\''main'\''")),
      ([$ac.jobs["tier0-fast"].steps[] | select((.run // "") | contains("run-dependabot-tier0.sh")) | ((.env.GH_TOKEN // "") == "") and ((.run // "") | contains("-u ACTIONS_RUNTIME_TOKEN") and contains("-u ACTIONS_CACHE_URL") and contains("-u ACTIONS_RESULTS_URL") and contains("-u ACTIONS_ID_TOKEN_REQUEST_TOKEN") and contains("-u GH_TOKEN") and contains("-u GITHUB_TOKEN"))] | (length == 1) and all),
      ([$ac.jobs["tier0-fast"].steps[] | select(.id == "scope") | ((.run // "") | contains("run-tier0.sh")) and ((.env.GH_TOKEN // "") == "") and ((.run // "") | contains("-u ACTIONS_RUNTIME_TOKEN") and contains("-u ACTIONS_CACHE_URL") and contains("-u ACTIONS_RESULTS_URL") and contains("-u ACTIONS_ID_TOKEN_REQUEST_TOKEN") and contains("-u GH_TOKEN") and contains("-u GITHUB_TOKEN"))] | (length == 1) and all),
      ([$ac.jobs["tier0-fast"].steps[] | select(.id == "resolve") | ((.run // "") | contains("dependabot-pr.mjs resolve") and contains(".ok == true and .allowedFiles == true")) and ((.env.GH_TOKEN // "") | contains("github.token"))] | (length == 1) and all),
      ([$ac.jobs["tier0-fast"].steps[] | select((.run // "") | contains("run-dependabot-tier0.sh")) | ((.if // "") | contains("steps.resolve.outputs.ok == '\''true'\''"))] | (length == 1) and all),
      ([$ac.jobs["tier0-fast"].steps[] | select(.id == "scope") | ((.if // "") | contains("steps.resolve.outputs.ok == '\''true'\''"))] | (length == 1) and all),
      (($ac.jobs["tier0-fast"].outputs.ok // "") == "${{ steps.resolve.outputs.ok }}"),
      (($ac.jobs["tier0-fast"].outputs.engine_changed // "") | contains("steps.resolve.outputs.engine_changed") and contains("steps.scope.outputs.engine_changed")),
      (($ac.jobs["auto-merge"].if // "") | (split("github.event_name == '\''issue_comment'\''")[1] // "") | contains("needs.tier0-fast.outputs.ok == '\''true'\''") and contains("needs.tier0-fast.outputs.engine_changed != '\''true'\''") and contains("needs.tier0-fast.outputs.app_or_harness_changed == '\''true'\''") and contains("needs.tier1-e2e.result == '\''success'\''") and contains("needs.perf-gate.result == '\''success'\''") and (contains("skipped") | not)),
      (($ac.jobs["tier0-fast"] | tostring) | test("secrets\\.|GH_APP_|GH_REVIEW_APP_|OPENCODE_|R2_|CLOUDFLARE_|AWS_") | not),
      (($ac.jobs["tier1-e2e"].if // "") | contains("!cancelled()")),
      (($ac.jobs["perf-gate"].if // "") | contains("!cancelled()")),
      (($ac.jobs["tier1-e2e"].steps[0].with.ref // "") | contains("'\''main'\''") and (contains("head_sha") | not)),
      (($ac.jobs["perf-gate"].steps[0].with.ref // "") | contains("'\''main'\''") and (contains("head_sha") | not)),
      ($ac.jobs["tier1-e2e"].steps[1].uses == "$/.github/actions/setup-r2"),
      ($ac.jobs["perf-gate"].steps[1].uses == "$/.github/actions/setup-r2"),
      (($ac.concurrency.group // "") | contains("app-ci-noop-") and contains("app-ci-dependabot-")),
      (($eb.jobs["resolve-dependabot"].if // "") | contains("oc-bridge-for-signature-studio[bot]") and contains("<!-- project-bridge:dependabot:run ")),
      ($eb.jobs["prepare-dependabot-engine"] == null),
      (($eb.jobs["build-dependabot-engine"] | tostring) | test("GH_APP_|GH_REVIEW_APP_|OPENCODE_|R2_|CLOUDFLARE_|AWS_|runs-on/cache|run-engine-gates\\.sh") | not),
      (($eb.jobs["build-dependabot-engine"].steps[1].with.ref // "") == "main" and ($eb.jobs["build-dependabot-engine"].steps[1].with.path // "") == "_main"),
      ([$eb.jobs["build-dependabot-engine"].steps[] | select((.run // "") | contains("_main/tools/harness-v2/run-dependabot-engine-pre.sh")) | ((.env.GH_TOKEN // "") == "") and ((.run // "") | contains("-u ACTIONS_RUNTIME_TOKEN") and contains("-u ACTIONS_CACHE_URL") and contains("-u ACTIONS_RESULTS_URL") and contains("-u ACTIONS_ID_TOKEN_REQUEST_TOKEN") and contains("-u GH_TOKEN") and contains("-u GITHUB_TOKEN"))] | (length == 1) and all),
      (($eb.jobs["bundle-dependabot-engine"].steps[0].with.ref // "") == "main"),
      (($eb.jobs["bundle-dependabot-engine"].steps | (map(.uses == "$/.github/actions/setup-dependabot-engine") | index(true)) as $s | (map((.uses // "") | startswith("actions/download-artifact@")) | index(true)) as $d | (map((.run // "") | contains("tools/harness-v2/run-dependabot-engine-gates.sh")) | index(true)) as $g | (map((.uses // "") | startswith("actions/upload-artifact@")) | index(true)) as $u | ($s != null and $d != null and $g != null and $u != null and $s < $d and $d < $g and $g < $u))),
      ([$eb.jobs["bundle-dependabot-engine"].steps[] | select((.run // "") | contains("tools/harness-v2/run-dependabot-engine-gates.sh")) | ((.env.GH_TOKEN // "") == "") and ((.run // "") | contains("-u ACTIONS_RUNTIME_TOKEN") and contains("-u ACTIONS_RUNTIME_URL") and contains("-u ACTIONS_CACHE_URL") and contains("-u ACTIONS_RESULTS_URL") and contains("-u ACTIONS_CACHE_SERVICE_V2") and contains("-u ACTIONS_ID_TOKEN_REQUEST_TOKEN") and contains("-u ACTIONS_ID_TOKEN_REQUEST_URL") and contains("-u GH_TOKEN") and contains("-u GITHUB_TOKEN"))] | (length == 1) and all),
      (($eb.jobs["bundle-dependabot-engine"] | tostring) | test("runs-on/cache/save|run-engine-gates\\.sh|boot-bundle\\.mjs|welcome-flow\\.mjs") | not),
      ((($eb.jobs["bundle-dependabot-engine"].env // {}) | tostring) | test("R2_|AWS_|GH_|OPENCODE_") | not),
      (($eb.jobs["bundle-dependabot-engine"].steps | (map((.uses // "") | startswith("actions/download-artifact@")) | index(true)) as $d | ($d != null and (.[$d:] | tostring | test("R2_|AWS_|GH_APP_|GH_REVIEW_APP_|OPENCODE_|secrets\\.|github\\.token") | not) and ([.[$d:][] | (.env // {}) | keys[]] | join(",") | test("GH_|GITHUB_") | not)))),
      (($eb.jobs["verify-dependabot-engine"].needs | index("resolve-dependabot") != null) and ($eb.jobs["verify-dependabot-engine"].needs | index("bundle-dependabot-engine") != null)),
      (($eb.jobs["verify-dependabot-engine"].steps[0].with.ref // "") == "main" and $eb.jobs["verify-dependabot-engine"].steps[0].with["persist-credentials"] == false),
      (($eb.jobs["verify-dependabot-engine"] | tostring) | test("dependabot-engine-rust|dep-rust") | not),
      (($eb.jobs["verify-dependabot-engine"].steps | (map(.uses == "$/.github/actions/setup-r2") | index(true)) as $r | (map(.uses == "$/.github/actions/verify-dependabot-engine") | index(true)) as $v | ($r != null and $v != null and $r < $v))),
      (($eb.jobs["e2e-tier1"].needs | index("verify-dependabot-engine") != null) and ($eb.jobs["e2e-tier1"].needs | index("bundle-dependabot-engine") == null) and (($eb.jobs["e2e-tier1"].if // "") | contains("needs.verify-dependabot-engine.result == '\''success'\''"))),
      (($eb.jobs["perf-gate"].needs | index("verify-dependabot-engine") != null) and ($eb.jobs["perf-gate"].needs | index("bundle-dependabot-engine") == null) and (($eb.jobs["perf-gate"].if // "") | contains("needs.verify-dependabot-engine.result == '\''success'\''"))),
      (($eb.jobs["build-engine"].if // "") | contains("dependabot[bot]") and contains("!cancelled()")),
      (($eb.jobs["build-engine"].steps[0].with.ref // "") == ""),
      (($eb.jobs["e2e-tier1"].steps[0].with.ref // "") | contains("'\''main'\''") and (test("head_sha|checkout_ref") | not)),
      (($eb.jobs["perf-gate"].steps[0].with.ref // "") | contains("'\''main'\''") and (test("head_sha|checkout_ref") | not)),
      ($eb.jobs["e2e-tier1"].steps[1].uses == "$/.github/actions/setup-r2"),
      ($eb.jobs["perf-gate"].steps[1].uses == "$/.github/actions/setup-r2"),
      ($eb.jobs["e2e-tier1"].steps[2].with | keys | all(IN("e2e-args","bundle-key","app-dist-artifact","artifact-name","r2-key-id","r2-secret-key"))),
      ($eb.jobs["perf-gate"].steps[2].with | keys | all(IN("e2e-args","bundle-key","app-dist-artifact","artifact-name","r2-key-id","r2-secret-key"))),
      (($eb.concurrency.group // "") | contains("engine-build-noop-") and contains("engine-build-dependabot-")),
      (([ $eb, $ac, $pr ] | tostring) | test("seed\\.tar|dependabot-engine-(seed|bundle)") | not)
    ] | all
  ' "$T/pr-review.yml.json" "$T/app-ci.yml.json" "$T/engine-build.yml.json")" true
ok "setup-dependabot-engine omits hyb-cache and vst-ext restores so Dependabot Cargo bumps exercise PR-built Rust binaries" \
  "$(jq -r '(.runs.steps | tostring | test("hyb-cache|hyb/cache|vst-ext|plugins/ott|plugins/serum2|plugins/vital") | not)' "$T/act-setup-dependabot-engine.json")" true
ok "verify-dependabot-engine strips ACTIONS_*, GH/GITHUB_TOKEN, and AWS/R2/RUNS_ON_S3/CLOUDFLARE_* around npm ci & run-dependabot-bundle-verify.sh" \
  "$(jq -r '[.runs.steps[] | select((.run // "") | contains("tools/harness-v2/run-dependabot-bundle-verify.sh")) | ((.env.GH_TOKEN // "") == "") and (["npm ci --prefix app", "bash tools/harness-v2/run-dependabot-bundle-verify.sh"] as $cmds | .run | split("\n") as $lines | [ $cmds[] as $cmd | [$lines[] | select(contains($cmd)) | (contains("-u ACTIONS_RUNTIME_TOKEN") and contains("-u ACTIONS_RUNTIME_URL") and contains("-u ACTIONS_CACHE_URL") and contains("-u ACTIONS_RESULTS_URL") and contains("-u ACTIONS_CACHE_SERVICE_V2") and contains("-u ACTIONS_ID_TOKEN_REQUEST_TOKEN") and contains("-u ACTIONS_ID_TOKEN_REQUEST_URL") and contains("-u GH_TOKEN") and contains("-u GITHUB_TOKEN") and contains("-u AWS_ACCESS_KEY_ID") and contains("-u AWS_SECRET_ACCESS_KEY") and contains("-u AWS_SESSION_TOKEN") and contains("-u AWS_REGION") and contains("-u AWS_DEFAULT_REGION") and contains("-u AWS_ENDPOINT_URL") and contains("-u RUNS_ON_S3_BUCKET_CACHE") and contains("-u RUNS_ON_S3_BUCKET_ENDPOINT") and contains("-u RUNS_ON_S3_FORCE_PATH_STYLE") and contains("-u R2_CACHE_ASSETS_ACCESS_KEY_ID") and contains("-u R2_CACHE_ASSETS_SECRET_ACCESS_KEY") and contains("-u R2_ARTIFACT_ACCESS_KEY_ID") and contains("-u R2_ARTIFACT_SECRET_ACCESS_KEY") and contains("-u CLOUDFLARE_API_TOKEN") and contains("-u CLOUDFLARE_ACCOUNT_ID"))] | (length == 1) and all ] | all)] | (length == 1) and all' "$T/act-verify-dependabot-engine.json")" true
for act_r2 in run-e2e run-perf-gate verify-dependabot-engine restore-engine-worker restore-external-extra setup-worker-e2e setup-engine-toolchain save-engine-caches; do
  ok "$act_r2 scopes r2-key-id/r2-secret-key & AWS_ACCESS_KEY_ID strictly to runs-on/cache steps" \
    "$(jq -r '[([.runs.steps[] | select(.run != null) | select(((.env // {}) | tostring | test("r2-key-id|r2-secret-key|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|R2_")) or (.run | test("inputs\\.r2-|secrets\\.R2_")))] | length == 0), ([.runs.steps[] | select((.env // {}) | tostring | test("r2-key-id|r2-secret-key|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY")) | ((.uses // "") | startswith("runs-on/cache"))] | all)] | all' "$T/act-$act_r2.json")" true
done
ok "engine-build: scope, build-engine, e2e-tier1, perf-gate, and verify-dependabot-engine have zero job-level R2/AWS env" \
  "$(jq -r '[((.jobs.scope.env // {}) | tostring | test("R2_|AWS_") | not), ((.jobs["build-engine"].env // {}) | tostring | test("R2_|AWS_") | not), ((.jobs["e2e-tier1"].env // {}) | tostring | test("R2_|AWS_") | not), ((.jobs["perf-gate"].env // {}) | tostring | test("R2_|AWS_") | not), ((.jobs["verify-dependabot-engine"].env // {}) | tostring | test("R2_|AWS_") | not), ([.jobs["build-engine"].steps[] | select(.run != null) | ((.env // {}) | tostring | test("AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|R2_") | not)] | all)] | all' "$T/engine-build.yml.json")" true
for dep_sh in run-dependabot-tier0.sh run-dependabot-engine-pre.sh run-dependabot-engine-gates.sh run-dependabot-bundle-verify.sh run-tier0.sh; do
  ok "$dep_sh unsets ACTIONS_* and GH/GITHUB_TOKEN" "$(
    nc=$(grep -vE '^[[:space:]]*#' "$top/tools/harness-v2/$dep_sh")
    all_u=true
    for v in ACTIONS_RUNTIME_TOKEN ACTIONS_RUNTIME_URL ACTIONS_CACHE_URL ACTIONS_RESULTS_URL ACTIONS_CACHE_SERVICE_V2 ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL GH_TOKEN GITHUB_TOKEN; do
      printf '%s\n' "$nc" | grep -qE "^[[:space:]]*unset[[:space:]].*\\b${v}\\b" || { all_u=false; break; }
    done
    echo "$all_u"
  )" true
  ok "$dep_sh also unsets GITHUB_ENV, GITHUB_PATH, App/OpenCode secrets, and ACTIONS/AWS/R2/RUNS_ON_S3/CLOUDFLARE/GH_APP/GH_REVIEW_APP/OPENCODE_* variables" "$(
    nc=$(grep -vE '^[[:space:]]*#' "$top/tools/harness-v2/$dep_sh")
    all_u=true
    for v in GITHUB_ENV GITHUB_PATH GH_APP_CLIENT_ID GH_APP_PEM GH_REVIEW_APP_CLIENT_ID GH_REVIEW_APP_PEM APP_PRIVATE_KEY OPENCODE_API_KEY OPENCODE_OIDC_CLIENT_ID AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_REGION AWS_DEFAULT_REGION AWS_ENDPOINT_URL RUNS_ON_S3_BUCKET_CACHE RUNS_ON_S3_BUCKET_ENDPOINT RUNS_ON_S3_FORCE_PATH_STYLE R2_CACHE_ASSETS_ACCESS_KEY_ID R2_CACHE_ASSETS_SECRET_ACCESS_KEY R2_ARTIFACT_ACCESS_KEY_ID R2_ARTIFACT_SECRET_ACCESS_KEY CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID; do
      printf '%s\n' "$nc" | grep -qE "^[[:space:]]*unset[[:space:]].*\\b${v}\\b" || { all_u=false; break; }
    done
    printf '%s\n' "$nc" | grep -qF "compgen -e | grep -E '^(ACTIONS|AWS|R2|RUNS_ON_S3|CLOUDFLARE|GH_APP|GH_REVIEW_APP|OPENCODE)_'" || all_u=false
    echo "$all_u"
  )" true
done
ok "run-dependabot-tier0.sh clears git credential.helper and extraheader on fetch" \
  "$(grep -vE '^[[:space:]]*#' "$top/tools/harness-v2/run-dependabot-tier0.sh" | grep -cE 'git -c credential\.helper= -c http\.https://github\.com/\.extraheader= fetch')" \
  1
ok "L-110 auto-merge-gate CHECK_* constants match workflow job names" "$(
  cd "$top" && node --input-type=module -e '
    import fs from "node:fs";
    import * as g from "./tools/harness-v2/auto-merge-gate.mjs";
    const [pr, ac, eb] = process.argv.slice(1).map((p) => JSON.parse(fs.readFileSync(p, "utf8")));
    console.log([
      ac.jobs["tier0-fast"]?.name === g.CHECK_TIER0,
      pr.jobs["llm-review"]?.name === g.CHECK_LLM_REVIEW,
      eb.jobs["build-engine"]?.name === g.CHECK_BUILD_ENGINE,
      eb.jobs["resolve-dependabot"]?.name === g.CHECK_RESOLVE_DEPENDABOT_ENGINE,
      eb.jobs["build-dependabot-engine"]?.name === g.CHECK_BUILD_DEPENDABOT_ENGINE,
      eb.jobs["bundle-dependabot-engine"]?.name === g.CHECK_BUNDLE_DEPENDABOT_ENGINE,
      eb.jobs["verify-dependabot-engine"]?.name === g.CHECK_VERIFY_DEPENDABOT_ENGINE,
    ].every(Boolean));
  ' "$T/pr-review.yml.json" "$T/app-ci.yml.json" "$T/engine-build.yml.json"
)" true
ok "pm-triage: event-driven issues/PR closed + non-halting decompose-request issue_comment only, pm-plan has ZERO GH_APP_/job-GH_TOKEN, zero 24h cap query (L-117), read-only config + auth scrub" \
  "$(jq -r '[((.on | keys | sort) == ["issue_comment","issues","pull_request"]), (.jobs["pm-plan"] | tostring | test("GH_APP_|botid") | not), (.jobs["pm-plan"].env.GH_TOKEN == null), (.jobs["pm-plan"].permissions.contents == "read"), ([.jobs["pm-plan"].steps[] | select((.run // "") | contains("opencode run")) | (.env.GH_TOKEN == null) and ((.run // "") | contains("write-readonly-config") and contains(".local/share/opencode"))] | (length == 1) and all), ([.jobs["pm-plan"].steps[] | .run // ""] | join("\n") | contains("issues?state=all&since=") | not)] | all' "$PMJ")" true
ok "pm-triage: suppresses double-firing on linked-issue PR merges, fetches 100-closed-issue dedupe window via collect-closed, uses action=apply has_actions, isolates noop/decompose concurrency, wires 1-shot validate retry, and restricts issue_comment strictly to worker decompose-request (L-115/L-117/L-121)" \
  "$(jq -r '[((.concurrency.group // "") | contains("pm-triage-decompose-") and contains("pm-triage-singleton") and contains("pm-triage-noop-") and contains("<!-- harness-v2:decompose-request -->")), (.concurrency["cancel-in-progress"] == false), (.jobs["pm-plan"]["timeout-minutes"] >= 20), (.jobs["pm-apply"].concurrency.group == "pm-apply-singleton" and .jobs["pm-apply"].concurrency["cancel-in-progress"] == false), ((.jobs["pm-plan"].if // "") | contains("agent/issue-") and contains("closes #") and contains("fixes #") and contains("resolves #") and contains("issue_comment") and contains("oc-worker-for-signature-studio[bot]") and contains("<!-- harness-v2:decompose-request -->")), ([.jobs["pm-plan"].steps[] | .run // ""] | join("\n") | contains("collect-open") and contains("collect-closed") and contains("closingIssuesReferences") and contains("triggerPr") and contains("collect-decompose") and contains("decomposeTarget") and contains(".action == \"apply\"") and contains("build-retry-prompt") and contains("for _t in 1 2")), ([.jobs[].steps[] | select((.run // "") | contains("${{"))] | length == 0), ([.jobs["pm-apply"].steps[] | select((.run // "") | contains("pm-triage.mjs apply")) | (.env.TRIGGER_EVENT == "${{ github.event_name }}") and (.env.TRIGGER_ISSUE_NUM == "${{ github.event.issue.number }}")] | (length == 1) and all)] | all' "$PMJ")" true
ok "Wave 2A+2B event-chain hardening: agent-v2 noop concurrency + checks:read + run-select-and-route.sh + report fallback + clean_merge + pr-review recheck/rerun + idempotent retries" "$(
  rsr="$top/tools/harness-v2/run-select-and-route.sh"
  jq_ok=$(jq -s -r '
    .[0] as $ag | .[1] as $pr | .[2] as $so |
    [
      (($ag.concurrency.group // "") | contains("agent-v2-noop-") and contains("oc-bridge-for-signature-studio[bot]") and contains("<!-- project-bridge:run")),
      ($ag.jobs.worker.permissions.checks == "read"),
      ([$ag.jobs["select-and-route"].steps[] | select(.id == "route") | (.run | contains("mint-app-token.sh") and contains("bash tools/harness-v2/run-select-and-route.sh"))] | (length == 1) and all),
      ([$ag.jobs.worker.steps[] | select(.uses == "$/.github/actions/setup-opencode" or .id == "agent" or ((.run // "") | contains("write-worker-config"))) | (.if == "steps.branch.outputs.clean_merge != '\''true'\''")] | (length == 3) and all),
      (($ag.jobs.report.if // "") | contains("needs.select-and-route.result == '\''failure'\''") and contains("needs.select-and-route.result == '\''cancelled'\''") and contains("<!-- project-bridge:run")),
      ($ag.jobs.report.env.SELECT_RES == "${{ needs.select-and-route.result }}" and $ag.jobs.report.env.EVENT_ISSUE == "${{ github.event.issue.number }}"),
      (($pr.concurrency.group // "") | (contains("pr-review:rerun") | not) and (contains("auto-merge:recheck") | not)),
      (($pr.jobs.resolve.if // "") | contains("github.event.issue.pull_request != null && startsWith(github.event.comment.body, '\''<!-- project-bridge:dependabot:'\'')") and contains("github.event.issue.pull_request == null") and contains("<!-- project-bridge:auto-merge:recheck ") and contains("<!-- project-bridge:pr-review:rerun ")),
      (($pr.jobs["auto-merge"].concurrency.group // "") | contains("needs.resolve.outputs.pr_number")),
      ([$pr.jobs[].steps[] | select((.run // "") | contains("${{"))] | length == 0),
      (($pr.jobs["auto-merge"].if // "") | (contains("<!-- project-bridge:pr-review:rerun ") | not)),
      ([$pr.jobs["auto-merge"].steps[] | select((.run // "") | contains("run-auto-merge.sh")) | ((.env.PR_REVIEW_RERUN_FAILED // "") == "")] | (length == 1) and all),
      ([$pr.jobs.resolve.steps[] | select(.id == "out") | (.run | contains("dependabot-pr.mjs resolve \"$GITHUB_EVENT_PATH\" --pr-review"))] | (length == 1) and all),
      ([$pr.jobs["submit-review"].steps[] | (.run // "") | select(contains("/reviews")) | contains("node:crypto") and contains("for _a in 1 2 3 4 5") and contains("pulls/$PR_NUMBER/reviews?per_page=100") and contains("comments?since=${t0}&per_page=100") and contains("continue;")] | (length == 1) and all),
      ([$so.runs.steps[] | (.run // "") | select(contains("curl")) | contains("--retry 4")] | (length == 3) and all)
    ] | all
  ' "$AJ" "$PRJ" "$T/act-setup-opencode.json")
  [ "$jq_ok" = "true" ] && [ -x "$rsr" ] && bash -n "$rsr" \
    && ! grep -vE '^[[:space:]]*#' "$rsr" | grep -qE 'github\.token|GITHUB_TOKEN' \
    && grep -qF 'mint-app-token.mjs' "$top/tools/harness-v2/mint-app-token.sh" \
    && ! grep -qF 'botid' "$top/tools/harness-v2/mint-app-token.sh" \
    && ! grep -qF 'halt-rerun-crash' "$top/tools/harness-v2/run-auto-merge.sh" \
    && grep -qF 'post_comment_idempotent' "$rsr" \
    && grep -qF 'post_comment_idempotent' "$top/tools/harness-v2/report-worker-attempt.sh" \
    && echo true || echo false
)" true
ok "L-116 operational constitution: pm-work/AGENTS.md, refreshed pm-work/README.md, AGENTS.md, docs/HARNESS_V2.md, instructions.tsv & normalized tools/e2e/README.md" "$(
  pma="$top/pm-work/AGENTS.md"
  pmr="$top/pm-work/README.md"
  e2er="$top/tools/e2e/README.md"
  [ -f "$pma" ] \
    && grep -qF 'cf kv keys put agent_kill_switch --body on' "$pma" \
    && grep -qF 'wrangler' "$pma" \
    && grep -qF 'L-115' "$pma" \
    && grep -qF 'L-116' "$pma" \
    && grep -qF 'プロダクト' "$pma" \
    && grep -qF 'pm-work/plan.md' "$pma" \
    && ! grep -qF '旧計画(参考)' "$pmr" \
    && grep -qF 'AGENTS.md' "$pmr" \
    && grep -qF 'L-116' "$top/AGENTS.md" \
    && grep -qF 'L-116' "$top/docs/HARNESS_V2.md" \
    && grep -qE $'^L-116\t2026-12-04\t' "$top/pm-work/ledger/instructions.tsv" \
    && grep -qF 'ss-Oz' "$e2er" \
    && grep -qF 'ss-build bundle' "$e2er" \
    && grep -qF 'inputs/installer-files.tsv' "$e2er" \
    && echo true || echo false
)" true
for f in app-ci.yml engine-build.yml pr-review.yml; do
  ok "$f wires immutable ref:main auto-merge runner gated on agent/issue- or auto-merge label" \
    "$(jq -r '[(.jobs["auto-merge"].steps[0].with.ref == "main"), ([.jobs["auto-merge"].steps[] | select((.run // "") | contains("bash tools/harness-v2/run-auto-merge.sh"))] | length == 1), (.jobs["auto-merge"].if | contains("head.repo.full_name == github.repository") and contains("!github.event.pull_request.draft") and contains("agent/issue-") and contains("auto-merge"))] | all' "$T/$f.json")" true
done
ok "app-ci: auto-merge prioritizes github.event.pull_request.head.sha before needs.tier0-fast.outputs.sha" \
  "$(jq -r '[.jobs["auto-merge"].steps[] | .run // ""] | join("\n") | contains("${{ github.event.pull_request.head.sha || needs.tier0-fast.outputs.sha }}") and (test("needs\\.tier0-fast\\.outputs\\.sha\\s*\\|\\|\\s*github\\.event\\.pull_request\\.head\\.sha|github\\.sha|GITHUB_SHA") | not)' "$T/app-ci.yml.json")" true
ok "engine-build: auto-merge uses needs.resolve-dependabot.outputs.head_sha || github.event.pull_request.head.sha (no GITHUB_SHA output)" \
  "$(jq -r '[.jobs["auto-merge"].steps[] | .run // ""] | join("\n") | contains("${{ needs.resolve-dependabot.outputs.head_sha || github.event.pull_request.head.sha }}") and (test("github\\.sha|GITHUB_SHA|needs\\.build-engine\\.outputs") | not)' "$T/engine-build.yml.json")" true
for f in "${ALL_WF[@]}"; do
  ok "no unclosed GitHub expression (e.g. unquoted # comment truncation): $f" \
    "$(jq -r '[.. | strings | select(contains("${{")) | select(contains("}}") | not)] | length' "$T/$f.json")" 0
done

# 5c. L-109 regression checks & C-11 global persist-credentials: false across ALL discovered workflows & actions
for f in "${ALL_WF[@]}"; do
  ok "L-109 zero GitHub API :write permissions in $f" \
    "$(jq -r '[((.permissions // {}) | to_entries[] | select(.value == "write")), ((.jobs // {})[] | (.permissions // {}) | to_entries[] | select(.key != "id-token" and .value == "write"))] | length' "$T/$f.json")" 0
  expected_oidc='[]'
  case "$f" in
    agent-v2.yml) expected_oidc='["worker"]' ;;
    pr-review.yml) expected_oidc='["llm-review"]' ;;
    pm-triage.yml) expected_oidc='["pm-plan"]' ;;
  esac
  ok "OIDC job-level id-token:write strictly scoped in $f" \
    "$(jq -c '[(.jobs // {}) | to_entries[] | select((.value.permissions // {})["id-token"] == "write") | .key] | sort' "$T/$f.json")" "$expected_oidc"
  ok "C-11 every actions/checkout sets persist-credentials: false in $f" \
    "$(jq -r '[(.jobs // {})[] | (.steps // [])[] | select((.uses // "") | startswith("actions/checkout@")) | select((.with // {})["persist-credentials"] != false)] | length' "$T/$f.json")" 0
done
for a in "${ALL_ACT[@]}"; do
  ok "C-11 every actions/checkout sets persist-credentials: false in action $a" \
    "$(jq -r '[(.runs.steps // [])[] | select((.uses // "") | startswith("actions/checkout@")) | select((.with // {})["persist-credentials"] != false)] | length' "$T/act-$a.json")" 0
done
# 5d. OpenCode Console OIDC migration (atomic L-103/L-108: zero OPENCODE_AUTH_JSON references, fail-closed OIDC exchange)
ok "OIDC migration: zero OPENCODE_AUTH_JSON / opencode-auth-json / auth import in workflows, actions, harness tools, AGENTS.md" \
  "$(grep -rnE 'OPENCODE_AUTH_JSON|opencode-auth-json|auth[[:space:]]+import' "$WF"/*.yml "$ACT"/*/action.yml "$top"/tools/harness-v2/* "$top/AGENTS.md" | wc -l | tr -d ' ')" 0
# 5e. L-113 strict 2-variable model policy (ONLY OPENCODE_MODEL & OPENCODE_MODEL_SLOW; zero legacy model vars/labels/hardcoded names)
ok "L-113: zero retired model vars/aliases/labels/hardcoded names across workflows, actions, harness-v2, AGENTS.md, docs/HARNESS_V2.md, README.md" \
  "$(grep -rnE 'HARNESS_MODEL_|HARNESS_MAX_ATTEMPTS|REVIEW_MODEL|PM_MODEL|ROUTED_MODEL|escalate-sonnet|needs-sonnet|worker-standard|worker-escalated|claude-haiku-5-5|claude-sonnet-5-5|Haiku 5\.5|Sonnet 5\.5' "$WF"/*.yml "$ACT"/*/action.yml "$top"/tools/harness-v2/* "$top/AGENTS.md" "$top/docs/HARNESS_V2.md" "$top/README.md" | wc -l | tr -d ' ')" 0
ok "L-113: agent-v2 wires ONLY OPENCODE_MODEL & OPENCODE_MODEL_SLOW + write-worker-config + report-worker-attempt.sh tier/stage markers" \
  "$(jq -r '[([.jobs["select-and-route"].steps[] | select(.id == "route") | (.env.OPENCODE_MODEL == "${{ vars.OPENCODE_MODEL }}") and (.env.OPENCODE_MODEL_SLOW == "${{ vars.OPENCODE_MODEL_SLOW }}")] | (length == 1) and all), ([.jobs.worker.steps[] | select((.run // "") | contains("model-router.mjs write-worker-config")) | (.env.OPENCODE_MODEL == "${{ vars.OPENCODE_MODEL }}") and (.env.OPENCODE_MODEL_SLOW == "${{ vars.OPENCODE_MODEL_SLOW }}") and (.env.ROUTED_TIER == "${{ steps.prep.outputs.tier }}")] | (length == 1) and all), (.jobs.report.env.ROUTES_JSON == "${{ needs.select-and-route.outputs.routes }}"), ([.jobs.report.steps[] | select((.run // "") | contains("bash tools/harness-v2/report-worker-attempt.sh")) | (.run | contains("mint-app-token.sh")) and ((.env.APP_PRIVATE_KEY // "") == "${{ secrets.GH_APP_PEM }}")] | (length == 1) and all), ((.jobs.report | tostring) | test("github\\.token|GITHUB_TOKEN") | not)] | all' "$AJ")" true
ok "agent-v2: canonical issue+stage meta.json, strict report-worker-attempt.sh delegation, and audited download-artifact pattern set" "$(
  rwa="$top/tools/harness-v2/report-worker-attempt.sh"
  rwj="$top/tools/harness-v2/run-worker-judge.sh"
  rwa_nc=$(grep -vE '^[[:space:]]*#' "$rwa")
  rwj_nc=$(grep -vE '^[[:space:]]*#' "$rwj")
  jq_ok=$(jq -s -r '
    .[0] as $ag | .[1] as $qr |
    [
      ([$ag.jobs.worker.steps[] | select(.id == "prep") | (.run | contains("{\"issue\":%s,\"stage\":\"infra\"}"))] | (length == 1) and all),
      ([$ag.jobs.worker.steps[] | select(.id == "agent") | (.run | contains("{\"issue\":%s,\"stage\":\"agent\"}") and contains("{\\\"issue\\\":%s,\\\"stage\\\":\\\"agent\\\"}") and contains("$RUNNER_TEMP/out/judge.txt") and contains("$RUNNER_TEMP/out/diff-review.md"))] | (length == 1) and all),
      ([$ag.jobs.worker.steps[] | select(.id == "judge") | (.run | contains("run-worker-judge.sh") and contains("$RUNNER_TEMP/out/judge.txt") and contains("$RUNNER_TEMP/out/diff-review.md"))] | (length == 1) and all),
      ([$ag.jobs.worker.steps[] | select(.id == "export") | (.run | contains("{\"issue\":%s,\"stage\":\"export\"}"))] | (length == 1) and all),
      ([$ag.jobs.worker.steps[] | select((.run // "") | contains("--redact")) | (.env.AGENT_OUTCOME == "${{ steps.agent.outcome }}") and (.env.JUDGE_OUTCOME == "${{ steps.judge.outcome }}") and (.env.EXPORT_OUTCOME == "${{ steps.export.outcome }}") and (.run | contains("diff-review.md") and contains("-type d -exec chmod -R u+rwX {} + -exec rm -rf {} +") and contains("-type l -delete") and contains("printf '\''{\"issue\":%s,\"stage\":\"%s\",\"exportOk\":%s}\\n'\'' \"$ISSUE\" \"$st\" \"$export_ok\""))] | (length == 1) and all),
      (([$ag.jobs.report.steps[] | .run // ""] | join("\n")) | (contains("artifacts/agent-v2-") | not) and contains("bash tools/harness-v2/report-worker-attempt.sh")),
      (([$qr.jobs.burndown.steps[] | .run // ""] | join("\n")) | contains("find \"$RUNNER_TEMP/results\" -name")),
      ([.[].jobs[]?.steps[]?, .[].runs?.steps[]? | select(((.uses // "") | startswith("actions/download-artifact@")) and ((.with.pattern // "") != "")) | .with.pattern] | sort == ["agent-v2-*","quarantine-*"])
    ] | all
  ' "$AJ" "$T/quarantine.yml.json" "$T/app-ci.yml.json" "$T/engine-build.yml.json" "$T/pm-triage.yml.json" "$T/pr-review.yml.json" "$T"/act-*.json)
  [ "$jq_ok" = "true" ] && [ -x "$rwa" ] && bash -n "$rwa" \
    && printf '%s\n' "$rwa_nc" | grep -qF 'attempt:pr-opened tier=$tier' \
    && printf '%s\n' "$rwa_nc" | grep -qF 'attempt:failed tier=$tier stage=$stage' \
    && printf '%s\n' "$rwa_nc" | grep -qF 'meta_matches_issue' \
    && printf '%s\n' "$rwa_nc" | grep -qF 'resolve_artifact_dir' \
    && ! printf '%s\n' "$rwa_nc" | grep -qE 'github\.token|GITHUB_TOKEN|claimed_count|report\.md' \
    && printf '%s\n' "$rwj_nc" | grep -qF '{"issue":%s,"stage":"judge"}' \
    && ! printf '%s\n' "$rwj_nc" | grep -qF '{"stage":"judge"}' \
    && echo true || echo false
)" true
ok "L-113: pr-review and pm-triage use ONLY vars.OPENCODE_MODEL (zero OPENCODE_MODEL_SLOW)" \
  "$(jq -s -r '.[0] as $pr | .[1] as $pm | [($pr.jobs["llm-review"].env.OPENCODE_MODEL == "${{ vars.OPENCODE_MODEL }}"), (($pr | tostring) | contains("OPENCODE_MODEL_SLOW") | not), ($pm.jobs["pm-plan"].env.OPENCODE_MODEL == "${{ vars.OPENCODE_MODEL }}"), (($pm | tostring) | contains("OPENCODE_MODEL_SLOW") | not)] | all' "$PRJ" "$PMJ")" true
ok "setup-opencode: fail-closed OIDC token exchange + SHA-256 verified bws OPENCODE_CONFIG_CONTENT fetch with 10x retry/jitter, ::add-mask::, and heredoc GITHUB_ENV (L-112/L-132)" \
  "$(jq -r '[((.inputs | keys | sort) == ["bws-access-token","bws-secret-id","client-id"]), (.inputs["client-id"].required == true), (.inputs["bws-access-token"].required == true), (.inputs["bws-secret-id"].required == false), (.inputs["bws-secret-id"].default == "8f1c2d19-08ae-4856-9362-b521018033ba"), ([.runs.steps[] | select((.run // "") | contains("opencode.ai/console/auth/oauth/token")) | (.env.AUDIENCE == "https://opencode.ai/console") and (.env.OPENCODE_OIDC_CLIENT_ID == "${{ inputs.client-id }}") and (.run | contains("ACTIONS_ID_TOKEN_REQUEST_TOKEN") and contains("ACTIONS_ID_TOKEN_REQUEST_URL") and contains("--config -") and (contains("--oauth2-bearer") | not) and (contains("subject_token=$oidc") | not) and contains("urn:ietf:params:oauth:grant-type:token-exchange") and contains("urn:ietf:params:oauth:token-type:jwt") and contains("jq -er") and contains("::add-mask::$oidc") and contains("::add-mask::$token") and contains("OPENCODE_API_KEY="))] | (length == 1) and all), ([.runs.steps[] | select((.run // "") | contains("bitwarden/sdk-sm/releases/download/bws-v")) | ((.env | keys | sort) == ["BWS_ACCESS_TOKEN","BWS_SECRET_ID"]) and (.env.BWS_ACCESS_TOKEN == "${{ inputs.bws-access-token }}") and (.env.BWS_SECRET_ID == "${{ inputs.bws-secret-id }}") and (.run | contains("exec env -u OPENCODE_API_KEY -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL") and contains("export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin") and contains("sha256sum -c -") and contains("unzip -q -o \"$bws_dir/bws.zip\" bws -d \"$bws_dir\"") and contains("trap '\''rm -rf \"$bws_dir\"'\'' EXIT") and contains("delays=(2 4 8 15 25 35 45 60 60)") and contains("for attempt in 1 2 3 4 5 6 7 8 9 10") and contains("secret get \"$BWS_SECRET_ID\" --output json") and (contains("--access-token") | not) and contains("jq -er") and contains("mask_val=${cfg//%/%25}") and contains("::add-mask::$mask_val") and contains("OPENCODE_CONFIG_CONTENT<<") and contains("unset BWS_ACCESS_TOKEN") and (contains("node") | not))] | (length == 1) and all)] | all' "$T/act-setup-opencode.json")" true
ok "agent-v2, pr-review, pm-triage wire client-id + bws-access-token and exec-scrub OIDC/OPENCODE_API_KEY/OPENCODE_CONFIG_CONTENT across every job run step" \
  "$(jq -s -r '
    [
      { doc: .[0], job: "worker" },
      { doc: .[1], job: "llm-review" },
      { doc: .[2], job: "pm-plan" }
    ] | all(
      .doc.jobs[.job].steps as $steps |
      ($steps | map(.uses == "$/.github/actions/setup-opencode") | index(true)) as $sidx |
      ($sidx != null) and
      ([$steps[] | select(.uses == "$/.github/actions/setup-opencode") | ((.with | keys | sort) == ["bws-access-token","client-id"]) and (.with["client-id"] == "${{ vars.OPENCODE_OIDC_CLIENT_ID }}") and (.with["bws-access-token"] == "${{ secrets.BWS_ACCESS_TOKEN }}")] | (length == 1) and all) and
      ([$steps[] | select((.run // "") | contains("opencode run")) | (.run | contains("exec env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL") and contains("-u GITHUB_ENV") and contains("-u GITHUB_PATH") and contains("OPENCODE_API_KEY=") and contains("OPENCODE_CONFIG_CONTENT="))] | (length == 1) and all) and
      ([$steps[] | select(.run != null) | .run | contains("exec env -u") and contains("-u ACTIONS_ID_TOKEN_REQUEST_TOKEN") and contains("-u ACTIONS_ID_TOKEN_REQUEST_URL")] | all) and
      ([$steps[($sidx + 1):][] | select(.run != null) | select((.run | contains("opencode run")) | not) | .run | contains("exec env -u OPENCODE_API_KEY -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL -u OPENCODE_CONFIG_CONTENT")] | all)
    )
  ' "$AJ" "$PRJ" "$PMJ")" true
ok "L-109 write steps avoid github.token/GITHUB_TOKEN and use mint-app-token.sh, run-auto-merge.sh, or direct App access_tokens minting" \
  "$(jq -s -r '
    [ .[] as $doc |
      (
        (($doc.jobs // {}) | to_entries[] | .key as $jname | .value as $job | ($job.steps // [])[] | { name: $jname, jenv: ($job.env // {}), step: . }),
        ((($doc.runs // {}).steps // [])[] | { name: "action", jenv: {}, step: . })
      ) |
      select((.step.run // "") | test("\\bgh\\s+(pr\\s+(create|edit|review|comment|merge|close|ready)|issue\\s+(comment|create|edit|close|reopen)|api\\s+-X\\s+(POST|PUT|PATCH|DELETE))\\b|\\bgit\\s+(commit|push)\\b|pm-triage\\.mjs\\s+apply")) |
      select(
        (((.jenv + (.step.env // {})) | tostring) | test("github\\.token|GITHUB_TOKEN")) or
        ((.step.run // "") | test("github\\.token|GITHUB_TOKEN")) or
        (((.step.run // "") | test("mint-app-token\\.sh|run-auto-merge\\.sh|/app/installations/.*access_tokens")) | not)
      ) | .name
    ] | length' \
    "$T/agent-v2.yml.json" "$T/pm-triage.yml.json" "$T/pr-review.yml.json" "$T/app-ci.yml.json" "$T/engine-build.yml.json" "$T/quarantine.yml.json" "$T"/act-*.json)" 0
ok "L-109 zero GIT_CONFIG_GLOBAL or GH_CONFIG_DIR writes to GITHUB_ENV across workflows & actions" \
  "$(jq -s -r '
    [ .[] |
      ((.jobs // {})[]?.steps // []), ((.runs // {}).steps // []) | .[] |
      select(((.run // "") | test("GIT_CONFIG_GLOBAL|GH_CONFIG_DIR")) and ((.run // "") | test("GITHUB_ENV")))
    ] | length' \
    "$T/agent-v2.yml.json" "$T/pm-triage.yml.json" "$T/pr-review.yml.json" "$T/app-ci.yml.json" "$T/engine-build.yml.json" "$T/quarantine.yml.json" "$T"/act-*.json)" 0
ok "every job calling \$/.github/actions/* has an earlier actions/checkout@ step" \
  "$(jq -s -r '
    [ .[] | (.jobs // {}) | to_entries[] |
      .key as $jname | (.value.steps // []) as $steps |
      ($steps | [to_entries[] | select((.value.uses // "") | startswith("actions/checkout@")) | .key] | min // -1) as $chk |
      $steps | to_entries[] |
      select((.value.uses // "") | startswith("$/.github/actions/")) |
      select(($chk < 0) or (.key <= $chk)) |
      $jname
    ] | length' \
    "$T/agent-v2.yml.json" "$T/pm-triage.yml.json" "$T/pr-review.yml.json" "$T/app-ci.yml.json" "$T/engine-build.yml.json" "$T/quarantine.yml.json")" 0
ok "agent-v2: report step 0 checks out immutable main" \
  "$(jq -r '[(.jobs.report.steps[0].uses | startswith("actions/checkout@")), (.jobs.report.steps[0].with.ref == "main")] | all' "$AJ")" true
ok "auto-merge-gate: zero github-actions[bot] literal (L-109)" \
  "$(grep -cF 'github-actions[bot]' "$top/tools/harness-v2/auto-merge-gate.mjs")" 0
ok "project-bridge: zero github-actions[bot] literal (L-109)" \
  "$(grep -cF 'github-actions[bot]' "$top/pm-work/project-bridge/src/index.ts")" 0
ok "L-115: project-bridge has ZERO timer-based re-poking of halted/In-progress/circuit-breaker tickets" "$(
  no_cooldown=$(grep -cE 'infra-cooldown-recovery|infraCooldownMs' "$top/pm-work/project-bridge/src/index.ts" "$top/tools/harness-v2/model-router.mjs" "$top/tools/select-targets.mjs" | awk -F: '{s+=$2} END{print s+0}')
  sweep_body=$(awk '/^export const sweepUnblocked = async/{f=1} f{print} f && /^};$/{exit}' "$top/pm-work/project-bridge/src/index.ts")
  sweep_bad=$(printf '%s\n' "$sweep_body" | grep -cE 'unfinishedStartCount|maxUnfinishedStarts|healed|statusOptions\["In review"\]' || true)
  [ "$no_cooldown" -eq 0 ] && [ -n "$sweep_body" ] && [ "$sweep_bad" -eq 0 ] && echo 0 || echo 1
)" 0

# 6. Decoupled CI & Composite Action reuse: zero ss-build endpoint calls; read-endpoint.mjs in setup-r2
ok "setup-r2 composite action uses tools/harness-v2/read-endpoint.mjs" "$(grep -c 'tools/harness-v2/read-endpoint.mjs' "$ACT/setup-r2/action.yml")" 1
ok "workflows & actions have ZERO ss-build endpoint calls" "$(grep -c 'ss-build endpoint' "$WF"/*.yml "$ACT"/*/action.yml | awk -F: '{s+=$2} END{print s}')" 0
ok "app-ci.yml has ZERO cargo build commands (reuses cached WASM)" "$(grep -cE '^[[:space:]]*(-[[:space:]]*run:[[:space:]]*)?cargo build' "$WF/app-ci.yml")" 0
ok "quarantine.yml has ZERO cargo build commands" "$(grep -cE '^[[:space:]]*(-[[:space:]]*run:[[:space:]]*)?cargo build' "$WF/quarantine.yml")" 0

# 7. Inline production deploys (zero workflow_run deploy.yml): app-ci skips R2 upload, engine-build syncs R2
ok "app-ci.yml deploy job targets production on main push & sync-r2=false" \
  "$(jq -r '[.jobs.deploy.environment, (.jobs.deploy.if | test("push.*refs/heads/main")), ([.jobs.deploy.steps[] | select(.uses == "$/.github/actions/deploy-worker") | .with["sync-r2"]][0])] | join("|")' "$T/app-ci.yml.json")" \
  "production|true|false"
ok "engine-build.yml deploy job targets production on main push & sync-r2=true" \
  "$(jq -r '[.jobs.deploy.environment, (.jobs.deploy.if | test("push.*refs/heads/main")), ([.jobs.deploy.steps[] | select(.uses == "$/.github/actions/deploy-worker") | .with["sync-r2"]][0])] | join("|")' "$T/engine-build.yml.json")" \
  "production|true|true"
ok "quarantine.yml gated strictly on run-quarantine PR label" \
  "$(jq -r '.jobs.quarantine.if' "$T/quarantine.yml.json")" "github.event.label.name == 'run-quarantine'"
ok "D-06: run-tier0.sh runs scrubbed npm run test:worker in both modes & quarantine.yml includes delivery area" "$(
  qr_has_delivery=$(jq -r '(.jobs.quarantine.strategy.matrix.area // []) | index("delivery") != null' "$T/quarantine.yml.json")
  t0="$top/tools/harness-v2/run-tier0.sh"
  if [ "$qr_has_delivery" = "true" ] &&
    grep -qF 'env -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY npm run test:worker --prefix "$dep_app/app"' "$t0" &&
    grep -qF 'env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY npm run test:worker --prefix app' "$t0"; then
    echo true
  else
    echo false
  fi
)" true
ok "T-02: dead specs/tools removed, gen-wave-plugins & plugin-hooks fixed, Tier-0 runs all pure-repo specs once without double-running" "$(
  t0="$top/tools/harness-v2/run-tier0.sh"
  dt0="$top/tools/harness-v2/run-dependabot-tier0.sh"
  gw="$top/pm-work/tools/gen-wave-plugins.mjs"
  ph="$top/tools/plugin-hooks/detect.mjs"
  if [ ! -e "$top/spec/filedlg-bridge.test.mjs" ] &&
    [ ! -e "$top/spec/instr-coverage.test.mjs" ] &&
    [ ! -e "$top/tools/instr-coverage" ] &&
    grep -qF "installer: join(root, 'inputs', 'installer-files.tsv')" "$gw" &&
    grep -qF 'lift/target/release/ss-build engine' "$gw" &&
    grep -qF 'lift/out-app/bundle/raw/ss-Oz' "$gw" &&
    ! grep -qF '../plugin-classes/pe.mjs' "$ph" &&
    grep -qF 'bash spec/workflow.test.sh --workflow-only' "$t0" &&
    grep -qF 'bash spec/workflow.test.sh --workflow-only' "$dt0" &&
    grep -qF 'for _spec in spec/*.test.mjs tools/e2e/test/*.test.mjs pm-work/tools/gen-wave-plugins.test.mjs; do' "$t0" &&
    grep -qF 'for _spec in spec/*.test.mjs tools/e2e/test/*.test.mjs pm-work/tools/gen-wave-plugins.test.mjs; do' "$dt0" &&
    grep -qF 'spec/harness-v2.test.mjs|spec/external-extract.test.mjs|spec/external-inno-legacy.test.mjs|spec/external-inno-small.test.mjs' "$t0" &&
    grep -qF 'spec/harness-v2.test.mjs|spec/external-extract.test.mjs|spec/external-inno-legacy.test.mjs|spec/external-inno-small.test.mjs' "$dt0"; then
    echo true
  else
    echo false
  fi
)" true

# 7b. Workers Preview Deploy (same-repo PRs only, immutable ref:main checkout, no production env, zero setup-r2, no R2 bindings/writes) & Wrangler fail-closed previews (D-01/D-02)
for f in app-ci.yml engine-build.yml; do
  ok "$f deploy-preview gated on same-repo PR, ref:main checkout, no production env, zero setup-r2, sync-r2!=true, preview-name=pr-*, Deploy PR Worker Preview prefix" \
    "$(jq -r '[(.jobs["deploy-preview"].environment // "none"), (.jobs["deploy-preview"].name | startswith("Deploy PR Worker Preview")), (.jobs["deploy-preview"].if | test("pull_request") and test("head\\.repo\\.full_name == github\\.repository")), ([.jobs["deploy-preview"].steps[] | select((.uses // "") | startswith("actions/checkout@")) | .with.ref == "main" and .with["persist-credentials"] == false] | (length == 1) and all), ([.jobs["deploy-preview"].steps[] | select(.uses == "$/.github/actions/setup-r2")] | length == 0), ([.jobs["deploy-preview"].steps[] | select(.uses == "$/.github/actions/deploy-worker") | (.with["sync-r2"] // "false") == "false"][0]), ([.jobs["deploy-preview"].steps[] | select(.uses == "$/.github/actions/deploy-worker") | .with["preview-name"]][0] | startswith("pr-"))] | join("|")' "$T/$f.json")" \
    "none|true|true|true|true|true|true"
done
ok "deploy-worker action supports preview-name, validates preview inputs + app/dist overlay + zero wrangler build, and guards R2 upload on preview-name == ''" \
  "$(jq -r '[(.inputs["sync-r2"].default == "false"), (.inputs["preview-name"] != null), ([.runs.steps[] | select(.with.command? == "preview --name ${{ inputs.preview-name }}")] | length == 1), ([.runs.steps[] | select((.run // "") | contains("ss-build upload")) | .if | contains("preview-name == '\'''\''")][0]), ([.runs.steps[] | select((.run // "") | contains("pr-[1-9][0-9]*") and contains("rm -rf app/dist"))] | length == 1), ([.runs.steps[] | select((.run // "") | contains("-type l") and contains("_headers") and contains("wrangler.*") and contains("c.build!==undefined"))] | length == 1)] | join("|")' "$T/act-deploy-worker.json")" \
  "true|true|true|true|true|true"
ok "app/wrangler.jsonc isolates PR previews: workers_dev=false, preview_urls=true, no build command, fail-closed Access vars, previews.r2_buckets==[], zero preview services (D-01/D-02/L-129)" \
  "$(node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").replace(/^\s*\/\/.*$/gm,"").replace(/\s\/\/ .*$/gm,"").replace(/,(\s*[}\]])/g,"$1")); console.log([c.workers_dev===false,c.preview_urls===true,c.build===undefined,Boolean(c.previews?.vars?.ACCESS_TEAM_DOMAIN),Boolean(c.previews?.vars?.ACCESS_AUD),Array.isArray(c.previews?.r2_buckets)&&c.previews.r2_buckets.length===0,!c.previews?.services?.length].join("|"))' "$top/app/wrangler.jsonc")" \
  "true|true|true|true|true|true|true"
ok "app/wrangler.jsonc uses signature-studio worker & signature-studio-* top-level R2 buckets with zero preview R2 buckets (L-104/D-01)" \
  "$(node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").replace(/^\s*\/\/.*$/gm,"").replace(/\s\/\/ .*$/gm,"").replace(/,(\s*[}\]])/g,"$1")); const prod=c.r2_buckets??[]; const prev=c.previews?.r2_buckets??[]; console.log([c.name==="signature-studio",prod.length>=2,prod.some(b=>b.binding==="ASSETS_BUCKET"),prod.some(b=>b.binding==="PERF_BUCKET"),prod.every(b=>String(b.bucket_name||"").startsWith("signature-studio-")),prev.length===0].join("|"))' "$top/app/wrangler.jsonc")" \
  "true|true|true|true|true|true"
ok "setup-r2 action uses signature-studio-cache R2 bucket (L-104)" \
  "$(grep -c 'RUNS_ON_S3_BUCKET_CACHE=signature-studio-cache' "$ACT/setup-r2/action.yml")" 1
ok "app-ci.yml pull_request has NO paths filter (prevents Protect main Ruleset deadlock)" \
  "$(jq -r '.on.pull_request.paths == null' "$T/app-ci.yml.json")" true
ok "app-ci.yml gates tier1-e2e, perf-gate, and deploy-preview on app_or_harness_changed == 'true'" \
  "$(jq -r '[.jobs["tier1-e2e"].if, .jobs["perf-gate"].if, .jobs["deploy-preview"].if] | all(contains("app_or_harness_changed == '\''true'\''"))' "$T/app-ci.yml.json")" true

# 7b2. Merge Queue foundation, stacked PR triggers, decoupled deploy-preview, fast-path bundle cache, and deploy transitive-skip fix
ok "app-ci & engine-build configure block-style merge_group and stacked agent/issue-* PR branches; engine-build drops pull_request.paths" \
  "$(jq -s -r '
    .[0] as $ac | .[1] as $eb |
    [
      ([ $ac, $eb ] | all(
        ((.on.merge_group.types // []) == ["checks_requested"]) and
        ((.on.merge_group.branches // []) == ["main"]) and
        ((.on.pull_request.branches // []) | index("main") != null and index("agent/issue-*") != null)
      )),
      ($eb.on.pull_request.paths == null),
      (($ac.jobs["tier0-fast"].if // "") | contains("merge_group")),
      (($ac.jobs["merge-gate"].name // "") == "Merge Gate (app-ci)"),
      (($ac.jobs["merge-gate"].if // "") | contains("always()") and contains("!cancelled()") and contains("pull_request") and contains("merge_group")),
      (($ac.jobs["merge-gate"].steps[0].env.STATE // "") | contains("engine_changed") and contains("app_or_harness_changed") and contains("github.actor != '\''dependabot[bot]'\''") and contains("github.event.pull_request.user.login != '\''dependabot[bot]'\''")),
      (($ac.jobs["merge-gate"].steps[0].run // "") | contains("[ \"$REQ\" = \"true\" ] && [ \"$E2E\" = \"success\" ] && [ \"$PF\" = \"success\" ]")),
      (($eb.jobs["merge-gate"].name // "") == "Merge Gate (engine-build)"),
      (($eb.jobs["merge-gate"].if // "") | contains("always()") and contains("!cancelled()") and contains("pull_request") and contains("merge_group")),
      (($eb.jobs["merge-gate"].steps[0].env.STATE // "") | contains("needs.scope.outputs.engine_changed == '\''true'\''") and contains("github.actor != '\''dependabot[bot]'\''") and contains("github.event.pull_request.user.login != '\''dependabot[bot]'\''")),
      (($eb.jobs["merge-gate"].steps[0].run // "") | contains("[ \"$REQ\" = \"true\" ] && [ \"$B\" = \"success\" ] && [ \"$E\" = \"success\" ] && [ \"$P\" = \"success\" ]")),
      ([$ac.jobs["tier1-e2e"].if, $ac.jobs["perf-gate"].if, $ac.jobs["deploy-preview"].if, $ac.jobs["auto-merge"].if, $eb.jobs["build-engine"].if, $eb.jobs["deploy-preview"].if, $eb.jobs["auto-merge"].if] | all(contains("github.actor != '\''dependabot[bot]'\''") and contains("github.event.pull_request.user.login != '\''dependabot[bot]'\''"))),
      ([ $ac, $eb ] | all(
        ((.jobs["deploy-preview"].if // "") | (contains("merge_group") | not)) and
        ((.jobs.deploy.if // "") | (contains("merge_group") | not)) and
        ((.jobs["auto-merge"].if // "") | (contains("merge_group") | not)) and
        ((.jobs["auto-merge"].needs // []) | index("deploy-preview") == null) and
        ((.jobs["auto-merge"].if // "") | (contains("deploy-preview") | not))
      ))
    ] | all
  ' "$T/app-ci.yml.json" "$T/engine-build.yml.json")" true
ok "engine-build: scope job + complete exact-hash bundle-hit fast-path + deploy/deploy-preview transitive-skip guard" \
  "$(jq -r '
    [
      (.jobs.scope.outputs.engine_changed == "${{ steps.detect.outputs.engine_changed }}"),
      (.jobs.scope.steps[0].with["fetch-depth"] == 0 and .jobs.scope.steps[0].with["persist-credentials"] == false),
      ([.jobs.scope.steps[] | (.run // "") | select(contains("tools/harness-v2/detect-engine-scope.sh"))] | length == 1),
      ((.jobs["build-engine"].needs == "scope") or ((.jobs["build-engine"].needs // []) | index("scope") != null)),
      ((.jobs["build-engine"].if // "") | contains("needs.scope.outputs.engine_changed == '\''true'\''") and contains("merge_group")),
      ([.jobs["build-engine"].steps[] | select(.id == "keys") | (.run // "") | contains("inputs/**") and contains("app/scripts/**") and contains("app/src/bundle/**") and contains("tools/installer-*.mjs") and contains("tools/external-inputs/**") and contains("tools/plugin-layout/**") and contains(".github/workflows/engine-build.yml") and contains(".github/actions/setup-engine-*/action.yml") and contains("tools/harness-v2/run-engine-*.sh") and contains("tools/harness-v2/extract-*.sh")] | (length == 1) and all),
      ([.jobs["build-engine"].steps[] | select(.id == "bundle-hit") | (.uses == "runs-on/cache/restore@v5.0.7") and (.with["restore-keys"] == null) and (.with.path == "lift/out-app/bundle") and ((.if // "") | contains("merge_group") and contains("refs/heads/main"))] | (length == 1) and all),
      ([.jobs["build-engine"].steps[] | select(.uses == "$/.github/actions/save-engine-caches") | (.with["bundle-key"] == "${{ steps.keys.outputs.engine_key }}")] | (length == 1) and all),
      ([.jobs["build-engine"].steps[] | select((.with.name // "") | startswith("func-names-")) | (.if == null) and (.with.path == "lift/out-app/bundle/wasm-func-names.tsv.gz")] | (length == 1) and all),
      (.jobs["build-engine"].steps | (map(.uses == "$/.github/actions/setup-engine-toolchain") | index(true)) as $tc | (map(.id == "fn") | index(true)) as $fn | (map(.uses == "$/.github/actions/save-engine-caches") | index(true)) as $sv | ($tc != null and $fn != null and $sv != null and $tc < $fn and $fn < $sv)),
      ([.jobs["build-engine"].steps[] | select(.id == "fn") | (.env.BUNDLE_HIT == "${{ steps.bundle-hit.outputs.cache-hit }}") and ((.run // "") | contains("tools/harness-v2/run-engine-gates.sh"))] | (length == 1) and all),
      ((.jobs.deploy.if // "") | contains("!cancelled()") and contains("needs.build-engine.result == '\''success'\''") and contains("needs.e2e-tier1.result == '\''success'\''") and contains("needs.perf-gate.result == '\''success'\''")),
      ((.jobs["deploy-preview"].if // "") | contains("!cancelled()") and contains("needs.build-engine.result == '\''success'\''") and contains("needs.e2e-tier1.result == '\''success'\''") and contains("needs.perf-gate.result == '\''success'\''"))
    ] | all
  ' "$T/engine-build.yml.json")" true
ok "runs-on/cache path parity: bundle-hit, save-engine-caches, run-e2e, run-perf-gate, agent-v2, and deploy-worker all use identical lift/out-app/bundle path" \
  "$(jq -s -r '
    .[0] as $eb | .[1] as $sec | .[2] as $e2e | .[3] as $pg | .[4] as $dw | .[5] as $ag |
    [
      ([$eb.jobs["build-engine"].steps[] | select(.id == "bundle-hit") | .with.path == "lift/out-app/bundle"] | (length == 1) and all),
      ([$sec.runs.steps[] | select(.uses == "runs-on/cache/save@v5.0.7" and .with.path == "lift/out-app/bundle" and .with.key == "${{ inputs.bundle-key }}")] | length == 1),
      ($e2e.inputs["bundle-paths"].default == "lift/out-app/bundle"),
      ([$pg.runs.steps[] | select(.uses == "runs-on/cache/restore@v5.0.7" and .with.path == "lift/out-app/bundle")] | length == 1),
      ([$dw.runs.steps[] | select(.uses == "runs-on/cache/restore@v5.0.7" and .with.path == "lift/out-app/bundle")] | length == 1),
      ([$ag.jobs.worker.steps[] | select(.uses == "runs-on/cache/restore@v5.0.7" and .with.path == "lift/out-app/bundle") | ((.with.key // "") | contains("inputs/**") and contains("app/src/bundle/**") and contains("tools/plugin-layout/**")) and (.with["restore-keys"] == null)] | (length == 1) and all)
    ] | all
  ' "$T/engine-build.yml.json" "$T/act-save-engine-caches.json" "$T/act-run-e2e.json" "$T/act-run-perf-gate.json" "$T/act-deploy-worker.json" "$T/agent-v2.yml.json")" true
ok "run-e2e, run-perf-gate, quarantine, and agent-v2 use complete exact engine-bundle key with ZERO legacy prefix fallback (L-103/L-108)" \
  "$(jq -s -r '
    .[0] as $e2e | .[1] as $pg | .[2] as $qr |
    [
      ([$e2e, $pg] | all(
        (.inputs["bundle-key"].required == false) and
        (.inputs["bundle-key"].default == "") and
        (.inputs["bundle-restore-keys"] == null) and
        ([.runs.steps[] | select(.uses == "runs-on/cache/restore@v5.0.7") | select(.with.path == "${{ inputs.bundle-paths }}" or .with.path == "lift/out-app/bundle") | ((.with.key // "") | contains("inputs/**") and contains("app/scripts/**") and contains("app/src/bundle/**") and contains("tools/installer-*.mjs") and contains("tools/external-inputs/**") and contains("tools/plugin-layout/**") and contains(".github/workflows/engine-build.yml") and contains(".github/actions/setup-engine-*/action.yml") and contains("tools/harness-v2/run-engine-*.sh") and contains("tools/harness-v2/extract-*.sh")) and (.with["restore-keys"] == null)] | (length == 1) and all)
      )),
      ([$qr.jobs.quarantine.steps[] | select(.id == "pr-bundle") | (.uses == "runs-on/cache/restore@v5.0.7") and (.with.path == "lift/out-app/bundle") and (.with["lookup-only"] == true) and (.with["restore-keys"] == null) and ((.with.key // "") | startswith("engine-bundle-pr-") and contains("inputs/**") and contains("app/scripts/**") and contains("app/src/bundle/**") and contains("tools/installer-*.mjs") and contains("tools/external-inputs/**") and contains("tools/plugin-layout/**") and contains(".github/workflows/engine-build.yml") and contains(".github/actions/setup-engine-*/action.yml") and contains("tools/harness-v2/run-engine-*.sh") and contains("tools/harness-v2/extract-*.sh"))] | (length == 1) and all),
      ([$qr.jobs.quarantine.steps[] | select(.uses == "$/.github/actions/run-e2e") | (.with["bundle-key"] == "${{ steps.pr-bundle.outputs.cache-hit == '\''true'\'' && steps.pr-bundle.outputs.cache-matched-key || '\'''\'' }}") and (.with["bundle-restore-keys"] == null)] | (length == 1) and all)
    ] | all
  ' "$T/act-run-e2e.json" "$T/act-run-perf-gate.json" "$T/quarantine.yml.json")" true
ok "zero legacy engine-bundle- prefix fallback or bundle-restore-keys anywhere in .github/" \
  "$(grep -rnE 'restore-keys:[[:space:]]*engine-bundle-|bundle-restore-keys' "$WF"/*.yml "$ACT"/*/action.yml | wc -l | tr -d ' ')" 0
ok "merge_group security: verify-merge-group.mjs runs from immutable base_sha worktree before secret jobs, build-engine omits R2_ARTIFACT_* on merge_group, and app-ci isolates dependabot merge_group to ref:main" \
  "$(jq -s -r '
    .[0] as $ac | .[1] as $eb | .[2] as $sea |
    [
      ([$ac.jobs["tier0-fast"].steps[] | select(.id == "resolve") | ((.if // "") | contains("merge_group")) and ((.run // "") | contains(".merge_group.base_sha") and contains("git worktree add --detach") and contains("verify-merge-group.mjs"))] | (length == 1) and all),
      ([$ac.jobs["tier1-e2e"].steps[0].with.ref, $ac.jobs["perf-gate"].steps[0].with.ref] | all(contains("needs.tier0-fast.outputs.ok == '\''dependabot'\''") and contains("'\''main'\''"))),
      ([$eb.jobs.scope.steps[] | select(.id == "verify-mg") | ((.if // "") == "github.event_name == '\''merge_group'\''") and ((.env.GH_TOKEN // "") | contains("github.token")) and ((.run // "") | contains(".merge_group.base_sha") and contains("git worktree add --detach") and contains("verify-merge-group.mjs"))] | (length == 1) and all),
      ([$eb.jobs["build-engine"].steps[] | select(.uses == "$/.github/actions/setup-engine-assets") | ((.with["r2-art-key-id"] // "") | contains("github.event_name != '\''merge_group'\''")) and ((.with["r2-art-secret-key"] // "") | contains("github.event_name != '\''merge_group'\''"))] | (length == 1) and all),
      ($sea.inputs["r2-art-key-id"].required == false and $sea.inputs["r2-art-secret-key"].required == false),
      ([$sea.runs.steps[] | select(((.env // {}) | has("AWS_ACCESS_KEY_ID")) and (.run != null)) | (.run | contains("AWS_ACCESS_KEY_ID:-") and contains("AWS_SECRET_ACCESS_KEY:-") and contains("exit 1"))] | (length == 1) and all)
    ] | all
  ' "$T/app-ci.yml.json" "$T/engine-build.yml.json" "$T/act-setup-engine-assets.json")" true
ok "engine-build: restack-children runs on push:main via immutable github.sha run-restack-children.sh with concurrency, persist-credentials=false and zero github.token" \
  "$(jq -r '
    .jobs["restack-children"] as $rc |
    [
      ($rc != null),
      ($rc.concurrency == "restack-children"),
      (($rc.if // "") | contains("push") and contains("refs/heads/main")),
      ($rc.steps[0].with.ref == "${{ github.sha }}" and $rc.steps[0].with["persist-credentials"] == false),
      (($rc | tostring) | test("github\\.token|GITHUB_TOKEN") | not),
      ([ $rc.steps[] | select((.run // "") | contains("bash tools/harness-v2/run-restack-children.sh")) | ((.env.APP_PRIVATE_KEY // "") | contains("secrets.GH_APP_PEM")) ] | (length == 1) and all)
    ] | all
  ' "$T/engine-build.yml.json")" true
ok "run-restack-children.sh sources mint-app-token.sh and runs restack-open-prs.mjs without github.token" \
  "$(grep -qF 'mint-app-token.sh' "$top/tools/harness-v2/run-restack-children.sh" && grep -qF 'restack-open-prs.mjs' "$top/tools/harness-v2/run-restack-children.sh" && ! grep -qE 'github\.token|GITHUB_TOKEN' "$top/tools/harness-v2/run-restack-children.sh" && echo true || echo false)" true
ok "restack-open-prs.mjs reuses auto-merge-gate.mjs for post-push enqueueMergeReadyPrs sweep" \
  "$(grep -qF "from './auto-merge-gate.mjs'" "$top/tools/harness-v2/restack-open-prs.mjs" && grep -qF 'enqueueMergeReadyPrs' "$top/tools/harness-v2/restack-open-prs.mjs" && echo true || echo false)" true

# 7c. Zero-emsdk toolchain cache (matched bare LLVM + C/C++ headers for native SIMD Blend2D), fast R2 build caches, Rust fmt/clippy gates & LEFTHOOK=0
ok "setup-engine-toolchain uses conditional emsdk bootstrap behind wasm-tc-llvm-v3 + c++/v1 + lib/clang (zero apt clang-20) and is wired into engine-build.yml" \
  "$(jq -s -r '.[0] as $eb | .[1] as $set | [([ $eb.jobs["build-engine"].steps[] | select(.uses == "$/.github/actions/setup-engine-toolchain") ] | length == 1), ([ $set.runs.steps[] | select((.with.key // "") | startswith("wasm-tc-llvm-v3-")) ] | length == 1), ([ $set.runs.steps[] | select((.uses // "") == "emscripten-core/setup-emsdk@v16") | .if | contains("steps.wasm-tc.outputs.cache-hit != '\''true'\''") ][0]), ([ $set.runs.steps[] | select((.run // "") | contains("include/c++/v1") and contains("lib/clang")) ] | length >= 1), ([ $set.runs.steps[] | select((.run // "") | contains("clang-20")) ] | length == 0)] | join("|")' "$T/engine-build.yml.json" "$T/act-setup-engine-toolchain.json")" \
  "true|true|true|true|true"
ok "setup-engine-assets caches blend2d archive, b2d1 in obj-cache, .br-cache, vst-ext, and hyb/cache" \
  "$(jq -r '[([.runs.steps[] | select((.with.path // "") | contains("lift/out-app/blend2d-*.tar.gz"))] | length == 1), ([.runs.steps[] | select((.with.key // "") | contains("lift/harness/b2d1/**"))] | length == 1), ([.runs.steps[] | select((.with.path // "") | contains("lift/out-app/.br-cache"))] | length == 1), ([.runs.steps[] | select((.with.path // "") | contains("lift/out-app/plugins/ott") and contains("lift/out-app/plugins/serum2") and contains("lift/out-app/plugins/vital"))] | length == 1), ([.runs.steps[] | select((.with.path // "") | contains("lift/out-app/hyb/cache"))] | length == 1)] | join("|")' "$T/act-setup-engine-assets.json")" \
  "true|true|true|true|true"
ok "setup-engine-assets caches plugin-builtin-* (host-extra/plugins) and passes HIT_PLUGINS to setup-engine-toolchain --extract-only" \
  "$(jq -s -r '.[0] as $sea | .[1] as $set | [([$sea.runs.steps[] | select(.id == "plugins-cache") | (.uses == "runs-on/cache@v5.0.7") and (.with.path == "lift/out-app/host-extra/plugins") and ((.with.key // "") | startswith("plugin-builtin-") and contains("ci/plugin-builtin-prefixes.txt"))] | length == 1), ([$sea.runs.steps[] | select(((.env // {}) | has("AWS_ACCESS_KEY_ID")) and (.run != null)) | ((.if // "") | contains("steps.plugins-cache.outputs.cache-hit != '\''true'\''")) and (.run | contains("steps.plugins-cache.outputs.cache-hit"))] | length == 1), ([$sea.runs.steps[] | .run // ""] | join("\n") | contains("HIT_PLUGINS=")), ([$set.runs.steps[] | select((.run // "") | contains("run-engine-assets.sh --extract-only")) | ((.if // "") | contains("env.HIT_PLUGINS != '\''true'\''")) and (.run | contains("HIT_PLUGINS"))] | length == 1)] | all' "$T/act-setup-engine-assets.json" "$T/act-setup-engine-toolchain.json")" true
ok "setup-dependabot-engine restores plugin-builtin-*, passes 5th arg to run-engine-assets.sh, and places plugin DLLs offline" \
  "$(jq -r '[([.runs.steps[] | select(.id == "plugins-cache") | (.uses == "runs-on/cache/restore@v5.0.7") and (.with.path == "lift/out-app/host-extra/plugins") and ((.with.key // "") | startswith("plugin-builtin-") and contains("ci/plugin-builtin-prefixes.txt")) and (.with["restore-keys"] == null)] | length == 1), ([.runs.steps[] | select(.id != "lock-keys" and ((.run // "") | contains("run-engine-assets.sh"))) | ((.if // "") | contains("steps.plugins-cache.outputs.cache-hit != '\''true'\''")) and (.run | contains(" 1 \"${{ steps.plugins-cache.outputs.cache-hit || '\''false'\'' }}\""))] | length == 1), ([.runs.steps[] | select((.run // "") | contains("node \"$tm/tools/place-plugin-dlls.mjs\" --root \"$PWD\" --strict")) | ((.env // {}) | length == 0) and (.run | contains("test -d lift/out-app/host-extra/plugins"))] | length == 1)] | all' "$T/act-setup-dependabot-engine.json")" true
ok "setup-engine-toolchain invokes run-engine-pre.sh" \
  "$(jq -r '[.runs.steps[] | .run // ""] | join("\n") | contains("bash tools/harness-v2/run-engine-pre.sh")' "$T/act-setup-engine-toolchain.json")" \
  true
for pre in run-engine-pre.sh run-dependabot-engine-pre.sh; do
  ok "$pre enforces Rust fmt, clippy, and unit test gates (non-comment)" "$(
    nc=$(grep -vE '^[[:space:]]*#' "$top/tools/harness-v2/$pre")
    all_ok=true
    for cmd in \
      'cargo fmt --manifest-path lift/Cargo.toml --all -- --check' \
      'cargo fmt --manifest-path lift/crates/ss-interp/Cargo.toml -- --check' \
      'cargo clippy --locked --manifest-path lift/Cargo.toml --workspace --all-targets -- -D warnings' \
      'cargo clippy --locked --manifest-path lift/crates/ss-interp/Cargo.toml --all-targets -- -D warnings' \
      'cargo clippy --locked --manifest-path lift/Cargo.toml -p ss-rt-rust --target wasm32-unknown-unknown -- -D warnings' \
      'cargo clippy --locked --manifest-path lift/crates/ss-interp/Cargo.toml --target wasm32-unknown-unknown -- -D warnings' \
      'cargo test --locked --manifest-path lift/Cargo.toml -p ss-build' \
      'cargo test --locked --manifest-path lift/Cargo.toml -p ss-rt-rust' \
      'cargo test --locked --manifest-path lift/crates/ss-interp/Cargo.toml'; do
      [ "$(printf '%s\n' "$nc" | grep -cFx "$cmd")" -eq 1 ] || { all_ok=false; break; }
    done
    echo "$all_ok"
  )" true
done
# 7c2. Always-on L-105 Performance Regression Gate wired into BOTH engine-build.yml and app-ci.yml
for f in engine-build.yml app-ci.yml; do
  ok "$f runs perf-gate via run-perf-gate action and gates deploy + deploy-preview" \
    "$(jq -r '[([.jobs["perf-gate"].steps[] | select(.uses == "$/.github/actions/run-perf-gate")] | length == 1), (.jobs.deploy.needs | index("perf-gate") != null), (.jobs["deploy-preview"].needs | index("perf-gate") != null)] | join("|")' "$T/$f.json")" \
    "true|true|true"
done
ok "run-perf-gate action executes tools/perf-gate/run.mjs with GITHUB_STEP_SUMMARY" \
  "$(jq -r '[.runs.steps[] | .run // ""] | join("\n") | contains("node tools/perf-gate/run.mjs") and contains("GITHUB_STEP_SUMMARY")' "$T/act-run-perf-gate.json")" \
  true
ok "agent-v2.yml exports LEFTHOOK=0 to prevent hook triggers in headless CI" \
  "$(jq -r '.env.LEFTHOOK' "$AJ")" "0"

# 7d. Idiomatic block-style YAML (zero YAML flow mappings {...} or flow sequences [...])
flow_nodes() { "$PY" -c '
import sys, yaml
def walk(n):
    if isinstance(n, yaml.CollectionNode):
        c = 1 if n.flow_style else 0
        if isinstance(n, yaml.MappingNode):
            return c + sum(walk(k) + walk(v) for k, v in n.value)
        return c + sum(walk(x) for x in n.value)
    return 0
print(walk(yaml.compose(open(sys.argv[1], encoding="utf-8"))))' "$1"; }
for f in "${ALL_WF[@]}"; do
  ok "block-style YAML (0 flow collections): $f" "$(flow_nodes "$WF/$f")" 0
done
for a in "${ALL_ACT[@]}"; do
  act_file="$ACT/$a/action.yml"
  [ -f "$act_file" ] || act_file="$ACT/$a/action.yaml"
  ok "block-style YAML (0 flow collections): action $a" "$(flow_nodes "$act_file")" 0
done

# 8. Tier-1 PR gating runs BOTH smoke AND regression; engine-build enforces boot <=15s & startStalls == 0
for f in engine-build.yml app-ci.yml; do
  ok "$f runs --scenarios smoke" "$(grep -c -- '--scenarios smoke' "$WF/$f" | awk '{print ($1>=2)?"yes":"no"}')" yes
  ok "$f runs --scenarios regression" "$(grep -c -- '--scenarios regression' "$WF/$f" | awk '{print ($1>=2)?"yes":"no"}')" yes
done
ok "verify-dependabot-engine action runs run-dependabot-bundle-verify.sh before runs-on/cache/save" \
  "$(jq -r '.runs.steps | (map((.run // "") | contains("tools/harness-v2/run-dependabot-bundle-verify.sh")) | index(true)) as $v | (map((.uses // "") | startswith("runs-on/cache/save@")) | index(true)) as $c | ($v != null and $c != null and $v < $c)' "$T/act-verify-dependabot-engine.json")" true
ok "engine-build.yml build-engine invokes run-engine-gates.sh" \
  "$(jq -r '[.jobs["build-engine"].steps[] | (.run // "") | select(test("(^|\\n)\\s*bash tools/harness-v2/run-engine-gates\\.sh(\\s|$)"))] | length == 1' "$T/engine-build.yml.json")" \
  true
ok "run-engine-gates.sh invokes verify-engine-bundle.sh (non-comment)" \
  "$(grep -vE '^[[:space:]]*#' "$top/tools/harness-v2/run-engine-gates.sh" | grep -cE '^[[:space:]]*(exec[[:space:]]+)?bash[[:space:]]+tools/harness-v2/verify-engine-bundle\.sh([[:space:]]|$)')" \
  1
ok "T-01: run-engine-gates.sh enforces real-DLL ss-pe & ss-decode Rust tests fail-closed with 0 SKIPPED" "$(
  reg="$top/tools/harness-v2/run-engine-gates.sh"
  nc=$(grep -vE '^[[:space:]]*#' "$reg")
  if printf '%s\n' "$nc" | grep -qF 'lift/out-app/host/binaries/win64/FLEngine_x64.dll' &&
    printf '%s\n' "$nc" | grep -qF 'lift/out-app/host/lift/out-ext/dsp_ippv2_x64.dll' &&
    printf '%s\n' "$nc" | grep -qF 'lift/out-app/dll/dsp_ippv2_x64.2000000.dll' &&
    printf '%s\n' "$nc" | grep -qF 'FLENGINE_PE=' &&
    printf '%s\n' "$nc" | grep -qF 'FLENGINE_DLL=' &&
    printf '%s\n' "$nc" | grep -qF 'DSP_IPPV2_PE=' &&
    printf '%s\n' "$nc" | grep -qF 'cargo test --locked --no-fail-fast --manifest-path lift/Cargo.toml -p ss-pe -p ss-decode -- --nocapture --skip dsp_ippv2_f_' &&
    printf '%s\n' "$nc" | grep -qF 'cargo test --locked --no-fail-fast --manifest-path lift/Cargo.toml -p ss-decode --test msvc_switch dsp_ippv2_f_ -- --nocapture' &&
    printf '%s\n' "$nc" | grep -qF 'SKIPPED|skip:'; then
    td="$T/t01-real-dll"
    rm -rf "$td"
    mkdir -p "$td/bin" "$td/lift/target/release" "$td/tools/harness-v2" \
      "$td/lift/out-app/bundle/raw/ss-Oz" "$td/lift/out-app/gen" "$td/tmp/wasm-tc/bin"
    printf '#!/usr/bin/env bash\nexit 0\n' > "$td/lift/target/release/ss-build"
    printf '#!/usr/bin/env bash\nexit 0\n' > "$td/tools/harness-v2/verify-engine-bundle.sh"
    chmod +x "$td/lift/target/release/ss-build" "$td/tools/harness-v2/verify-engine-bundle.sh"
    printf '{"bundle":{"version":"t01-test"}}\n' > "$td/lift/out-app/bundle/raw/ss-Oz/manifest.json"
    printf '0\tfn\n' > "$td/lift/out-app/gen/wasm-func-names.tsv"
    cat > "$td/bin/cargo" <<'CARGO_STUB'
#!/usr/bin/env bash
set -euo pipefail
mode=$(cat "$PWD/.stub-mode")
case "$mode" in
  skip_upper)
    echo "SKIPPED: $FLENGINE_PE: missing" >&2
    echo "test result: ok. 10 passed; 0 failed; 0 ignored; 0 measured; 2 filtered out; finished in 0.00s"
    exit 0 ;;
  skip_lower)
    echo "skip: $FLENGINE_DLL not found" >&2
    echo "test result: ok. 10 passed; 0 failed; 0 ignored; 0 measured; 2 filtered out; finished in 0.00s"
    exit 0 ;;
  mismatch)
    if printf '%s\n' "$*" | grep -q -- '--skip dsp_ippv2_f_'; then
      echo "test result: ok. 10 passed; 0 failed; 0 ignored; 0 measured; 3 filtered out; finished in 0.00s"
    else
      echo "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 10 filtered out; finished in 0.00s"
    fi
    exit 0 ;;
  fail_rc)
    if printf '%s\n' "$*" | grep -q -- '--skip dsp_ippv2_f_'; then
      echo "test result: FAILED. 10 passed; 1 failed; 0 ignored; 0 measured; 2 filtered out; finished in 0.00s"
      exit 101
    else
      echo "pass2-ran" > "$PWD/.pass2-ran"
      echo "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 70 filtered out; finished in 0.00s"
      exit 0
    fi ;;
  ok)
    [ "$CARGO_INCREMENTAL" = "0" ] || exit 9
    [ "$CARGO_PROFILE_DEV_DEBUG" = "0" ] || exit 10
    [ "$FLENGINE_PE" = "$PWD/lift/out-app/host/binaries/win64/FLEngine_x64.dll" ] || exit 11
    [ "$FLENGINE_DLL" = "$PWD/lift/out-app/host/binaries/win64/FLEngine_x64.dll" ] || exit 12
    [ "$BLEND2D_PE" = "$PWD/lift/out-app/dll/Blend2D.4700000.dll" ] || exit 13
    [ "$FREETYPE_PE" = "$PWD/lift/out-app/dll/freetype_x64.4b00000.dll" ] || exit 14
    [ "$QFC_PE" = "$PWD/lift/out-app/host/lift/out-qfc/quickfontcache_x64.dll" ] || exit 15
    [ "$SYTRUS_PE" = "$PWD/lift/out-app/host/lift/out-plugins/generators.sytrus.sytrus_x64.dll" ] || exit 16
    [ "$BALANCE_PE" = "$PWD/lift/out-app/host/lift/out-plugins/effects.fruity-balance.fruity_balance_x64.dll" ] || exit 17
    if printf '%s\n' "$*" | grep -q -- '--skip dsp_ippv2_f_'; then
      [ "$DSP_IPPV2_PE" = "$PWD/lift/out-app/host/lift/out-ext/dsp_ippv2_x64.dll" ] || exit 18
      echo "test result: ok. 238 passed; 0 failed; 0 ignored; 0 measured; 2 filtered out; finished in 0.00s"
    else
      [ "$DSP_IPPV2_PE" = "$PWD/lift/out-app/dll/dsp_ippv2_x64.2000000.dll" ] || exit 19
      echo "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 70 filtered out; finished in 0.00s"
    fi
    exit 0 ;;
esac
exit 99
CARGO_STUB
    chmod +x "$td/bin/cargo"
    run_case() {
      printf '%s\n' "$1" > "$td/.stub-mode"
      (cd "$td" && PATH="$td/bin:$PATH" RUNNER_TEMP="$td/tmp" GITHUB_OUTPUT="$td/out.txt" BUNDLE_HIT=false bash "$reg") >/dev/null 2>&1
    }
    c_missing=false; run_case ok || c_missing=true
    for rel in \
      "lift/out-app/host/binaries/win64/FLEngine_x64.dll" \
      "lift/out-app/host/lift/out-ext/dsp_ippv2_x64.dll" \
      "lift/out-app/dll/dsp_ippv2_x64.2000000.dll" \
      "lift/out-app/dll/Blend2D.4700000.dll" \
      "lift/out-app/dll/freetype_x64.4b00000.dll" \
      "lift/out-app/host/lift/out-qfc/quickfontcache_x64.dll" \
      "lift/out-app/host/lift/out-plugins/generators.sytrus.sytrus_x64.dll" \
      "lift/out-app/host/lift/out-plugins/effects.fruity-balance.fruity_balance_x64.dll" \
      "lift/out-app/host-extra/plugins/Plugins/Fruity/Effects/Fruity Balance/Fruity Balance_x64.dll" \
      "lift/out-app/host-extra/plugins/Plugins/Fruity/Effects/Fruity Filter/Fruity Filter_x64.dll"; do
      mkdir -p "$td/$(dirname "$rel")"
      printf 'MZ' > "$td/$rel"
    done
    c_skip_u=false; run_case skip_upper || c_skip_u=true
    c_skip_l=false; run_case skip_lower || c_skip_l=true
    c_mismatch=false; run_case mismatch || c_mismatch=true
    rm -f "$td/.pass2-ran"
    c_fail_rc=false; { ! run_case fail_rc; } && [ -f "$td/.pass2-ran" ] && c_fail_rc=true
    c_ok=false; run_case ok && grep -qx 'v=t01-test' "$td/out.txt" && c_ok=true
    printf '%s|%s|%s|%s|%s|%s' "$c_missing" "$c_skip_u" "$c_skip_l" "$c_mismatch" "$c_fail_rc" "$c_ok"
  else
    echo static-fail
  fi
)" "true|true|true|true|true|true"
ok "run-dependabot-bundle-verify.sh invokes verify-engine-bundle.sh (non-comment)" \
  "$(grep -vE '^[[:space:]]*#' "$top/tools/harness-v2/run-dependabot-bundle-verify.sh" | grep -cE '^[[:space:]]*(exec[[:space:]]+)?bash[[:space:]]+tools/harness-v2/verify-engine-bundle\.sh([[:space:]]|$)')" \
  1
ok "verify-engine-bundle.sh gates boot elapsedMs <= 15000 (non-comment)" \
  "$(grep -vE '^[[:space:]]*#' "$top/tools/harness-v2/verify-engine-bundle.sh" | grep -cF 'elapsedMs <= 15000')" \
  1
ok "verify-engine-bundle.sh gates startStalls == 0 (non-comment)" \
  "$(grep -vE '^[[:space:]]*#' "$top/tools/harness-v2/verify-engine-bundle.sh" | grep -cF 'startStalls // 0')" \
  1

# 9. Zero add-mask outside setup-opencode OIDC/BWS token lines, zero python commands, and stdin redirection for opencode run across all workflows & composite actions
ok "workflows & non-setup-opencode actions: zero add-mask" "$(
  mask_files=("$WF"/*.yml)
  for p in "$ACT"/*/action.yml; do
    [ "$p" = "$ACT/setup-opencode/action.yml" ] || mask_files+=("$p")
  done
  grep -cF 'add-mask' "${mask_files[@]}" | awk -F: '{s+=$2} END{print s+0}'
)" 0
ok "setup-opencode: zero disallowed add-mask lines (only \$oidc, \$token, and \$mask_val)" \
  "$(grep -F 'add-mask' "$ACT/setup-opencode/action.yml" | grep -cvE '^[[:space:]]*echo[[:space:]]+"::add-mask::\$(oidc|token|mask_val)"[[:space:]]*$')" 0
ok "workflows & actions: zero python commands" "$(grep -cE '(^|[^a-zA-Z0-9_])python3?(\s|$)' "$WF"/*.yml "$ACT"/*/action.yml | awk -F: '{s+=$2} END{print s}')" 0
ok "workflows & actions: opencode run avoids \$(cat ...) CLI arg (single-line & multi-line)" "$("$PY" -c '
import glob, json, re, sys
def has_bad_opencode(script):
    s = re.sub(r"\\[ \t]*\n", " ", script)
    cmds, cur, q, esc, depth = [], [], None, False, 0
    for ch in s:
        if esc:
            cur.append(ch); esc = False; continue
        if ch == "\\" and q != "\x27":
            cur.append(ch); esc = True; continue
        if q:
            if ch == q: q = None
            cur.append(ch)
        elif ch in ("\"", "\x27"):
            q = ch; cur.append(ch)
        elif ch == "(":
            depth += 1; cur.append(ch)
        elif ch == ")":
            depth = max(0, depth - 1); cur.append(ch)
        elif depth == 0 and ch in ("\n", ";", "|", "&"):
            cmds.append("".join(cur)); cur = []
        else:
            cur.append(ch)
    if cur: cmds.append("".join(cur))
    return any(re.search(r"\bopencode\s+run\b", c) and re.search(r"\$\(\s*(?:cat\b|<)|`\s*(?:cat\b|<)", c) for c in cmds)

assert has_bad_opencode("opencode run --agent x \"$(< f)\"")
assert has_bad_opencode("opencode run --agent x \"$(cat f)\"")
assert has_bad_opencode("opencode run --agent x \"`< f`\"")
assert not has_bad_opencode("opencode run --agent x < f")

bad = 0
for p in sorted(glob.glob(sys.argv[1] + "/*.json")):
    d = json.load(open(p, encoding="utf-8"))
    runs = []
    for j in (d.get("jobs") or {}).values():
        for st in (j.get("steps") or []):
            if st.get("run"): runs.append(st["run"])
    for st in ((d.get("runs") or {}).get("steps") or []):
        if st.get("run"): runs.append(st["run"])
    for r in runs:
        if has_bad_opencode(r): bad += 1
print(bad)
' "$T")" 0

# 10. Wave 4 (L-117) + L-134: worker actions:read + failing job log excerpts + zero pm-triage/model-router caps + oc-bridge L-134 deadlock circuit breaker + linked-issue recheck/rerun + L-117/L-134 ledger
ok "Wave 4 (L-117) + L-134: worker actions:read + failing job log excerpts + zero pm-triage/model-router caps + oc-bridge L-134 deadlock circuit breaker + linked-issue recheck/rerun + L-117/L-134 ledger" "$(
  pwb="$top/tools/harness-v2/prepare-worker-branch.sh"
  pmjs="$top/tools/harness-v2/pm-triage.mjs"
  mrjs="$top/tools/harness-v2/model-router.mjs"
  rsr="$top/tools/harness-v2/run-select-and-route.sh"
  rwa="$top/tools/harness-v2/report-worker-attempt.sh"
  dpjs="$top/tools/harness-v2/dependabot-pr.mjs"
  pbts="$top/pm-work/project-bridge/src/index.ts"
  ledger="$top/pm-work/ledger/instructions.tsv"
  l134_nf=$(awk -F'\t' '$1 == "L-134" && $2 == "2026-12-17" { print NF }' "$ledger")
  jq_ok=$(jq -r '[.jobs.worker.permissions.actions == "read", (.jobs["select-and-route"].outputs.halted == null)] | all' "$T/agent-v2.yml.json")
  if [ "$jq_ok" = "true" ] &&
    [ "$l134_nf" = "5" ] &&
    grep -qF 'select-failing-jobs' "$pwb" &&
    grep -qF 'actions/jobs/$job_id/logs' "$pwb" &&
    grep -qF '"$ci_job_logs_dir"' "$pwb" &&
    ! grep -qE 'MAX_OPEN_TASKS|MAX_PM_ISSUES_24H|isSubstantiveBreakerComment|hasActiveSubstantiveBreaker|CIRCUIT_BREAKER_MARKER|deriveCircuitBreakerState|hasActiveCircuitBreaker|haltedTaskCount|circuitBroken' "$pmjs" &&
    ! grep -qE 'CIRCUIT_BREAKER_MARKER|escalate-split|breakerTripped|MAX_SLOW_FAILURES|MAX_INFRA_FAILURES|MAX_CONFLICT_RETRIES|MAX_CI_FAILURE_RETRIES|MAX_UNBLOCKED_RETRIES|MAX_FAILED_ATTEMPTS' "$mrjs" &&
    grep -qF '<!-- harness-v2:decompose-request -->' "$rsr" &&
    ! grep -qE 'escalate-split|circuit-breaker' "$rsr" &&
    ! grep -qF 'circuit-breaker' "$rwa" &&
    ! grep -qE 'CIRCUIT_BREAKER_MARKER|halt-rerun-crash' "$dpjs" &&
    ! grep -qF 'circuit-breaker' "$top/tools/select-targets.mjs" &&
    ! grep -qE 'maxConcurrentWorkers|maxCiFailureRetries|maxUnmergedPrRequeues|maxUnfinishedStarts|breakerMarker' "$pbts" &&
    grep -qF 'circuitBreakerPrefix' "$pbts" &&
    grep -qF 'maxLaunchesPerSweep' "$pbts" &&
    grep -qF 'prReviewRerunCooldownMs' "$pbts" &&
    grep -qF 'inspectCommitChecksForRecheck' "$pbts" &&
    grep -qF 'preserveBlockedBacklog' "$pbts" &&
    grep -qE '^L-117	' "$ledger" &&
    grep -qE '^L-134	' "$ledger"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 6: agent-v2 judge step timeout-minutes=45 + DIRTY PR self-healing + unbounded --area accept guard" "$(
  jq_ok=$(jq -r '[.jobs.worker.steps[] | select(.id == "judge") | .["timeout-minutes"] == 45] | length == 1 and all' "$T/agent-v2.yml.json")
  if [ "$jq_ok" = "true" ] &&
    grep -qF 'notifyMergeConflict' "$top/tools/harness-v2/auto-merge-gate.mjs" &&
    grep -qF 'isConflictingPr' "$top/tools/harness-v2/auto-merge-gate.mjs" &&
    grep -qF 'mergeStateStatus' "$top/tools/harness-v2/restack-open-prs.mjs" &&
    grep -qF 'isUnboundedE2eAreaSegment' "$top/tools/harness-v2/pm-triage.mjs"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 9: pr-review build-diff + paginated --prior-reviews wiring, llm-review safe trim, pm-triage NOT_PLANNED stateReason + fetch-depth=50 recentMainCommits, E2E stderr diagnostics" "$(
  pr_ok=$(jq -r '
    .jobs["llm-review"] as $lr |
    ([$lr.steps[] | .run // ""] | join("\n")) as $runs |
    [
      ($lr.permissions.contents == "read" and $lr.permissions.issues == "read" and $lr.permissions["pull-requests"] == "read" and $lr.permissions["id-token"] == "write"),
      ($runs | contains("gh api --paginate \"repos/$GH_REPO/pulls/$PR_NUMBER/reviews?per_page=100\"")),
      ($runs | contains("trusted-main/tools/harness-v2/llm-review.mjs\" build-diff \"origin/$BASE_REF\" FETCH_HEAD \"$RUNNER_TEMP/diff.patch\"")),
      ($runs | contains("--prior-reviews \"$RUNNER_TEMP/prior-reviews.json\"")),
      ($runs | contains("git diff --no-renames \"origin/$BASE_REF...FETCH_HEAD\"") | not)
    ] | all
  ' "$PRJ")
  pm_ok=$(jq -r '
    .jobs["pm-plan"] as $pp | .jobs["pm-apply"] as $pa |
    [
      ($pp.permissions.contents == "read" and $pp.permissions.issues == "read" and $pp.permissions["pull-requests"] == "read" and $pp.permissions["id-token"] == "write"),
      ($pp.steps[0].with["fetch-depth"] == 50 and $pp.steps[0].with["persist-credentials"] == false),
      ($pa.steps[0].with["fetch-depth"] == null and $pa.steps[0].with["persist-credentials"] == false),
      ([$pp.steps[] | .run // ""] | join("\n") | contains("collect-closed") and contains("git log --first-parent -n 40") and contains("recentMainCommits"))
    ] | all
  ' "$T/pm-triage.yml.json")
  if [ "$pr_ok" = "true" ] && [ "$pm_ok" = "true" ] &&
    grep -qF 'trimMessageSafe' "$top/tools/harness-v2/llm-review.mjs" &&
    grep -qF 'buildContextualDiff' "$top/tools/harness-v2/llm-review.mjs" &&
    grep -qF 'extractPriorBlockingReviews' "$top/tools/harness-v2/llm-review.mjs" &&
    grep -qF 'states: CLOSED, first: 100' "$top/tools/harness-v2/pm-triage.mjs" &&
    grep -qF 'closedAt' "$top/tools/harness-v2/pm-triage.mjs" &&
    grep -qF 'stateReason' "$top/tools/harness-v2/pm-triage.mjs" &&
    grep -qF 'author { login __typename }' "$top/tools/harness-v2/pm-triage.mjs" &&
    grep -qF 'formatRecentMainCommits' "$top/tools/harness-v2/pm-triage.mjs" &&
    grep -qF 'formatCrashCrawlFailureLines' "$top/tools/e2e/scenarios/regression/r21-welcome-ui-crash-crawl.mjs" &&
    grep -qF 'formatFailureDiagnostics' "$top/tools/e2e/run.mjs"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 10: rust-ss-build-v3 caches all 4 lift release binaries + worker fail-safe build, x64 Shared\\*.dll pre-extraction, plugin-run dialog hardening, r15/r12 diagnostics, pm-triage plugin target dedupe" "$(
  cache_ok=$(jq -s -r '
    .[0] as $set | .[1] as $rew | .[2] as $dw |
    ([$set.runs.steps[] | select((.with.key // "") | startswith("rust-ss-build-v3-"))] | .[0]) as $sc |
    ([$rew.runs.steps[] | select((.with.key // "") | startswith("rust-ss-build-v3-"))] | .[0]) as $rc |
    ([$dw.runs.steps[] | select((.with.key // "") | startswith("rust-ss-build-v3-"))] | .[0]) as $dc |
    [
      ($sc != null and $rc != null and $dc != null),
      ($sc.with["restore-keys"] == "rust-ss-build-v3-" and $rc.with["restore-keys"] == "rust-ss-build-v3-"),
      ($sc.with.path == $rc.with.path),
      ($sc.with.path | contains("lift/target/release/ss-build") and contains("lift/target/release/ss-wasmgen") and contains("lift/target/release/ss-pe") and contains("lift/target/release/ss-decode")),
      ([ $set, $rew, $dw ] | tostring | test("rust-ss-build-(?!v3)") | not),
      ([$rew.runs.steps[] | .run // ""] | join("\n") | contains("exec env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL") and contains("steps.rust-cache.outputs.cache-hit") and contains("lift/target/release/ss-wasmgen") and contains("env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL cargo build --release --locked --manifest-path lift/Cargo.toml"))
    ] | all
  ' "$T/act-setup-engine-toolchain.json" "$T/act-restore-engine-worker.json" "$T/act-deploy-worker.json")
  pbp="$top/ci/plugin-builtin-prefixes.txt"
  if [ "$cache_ok" = "true" ] &&
    grep -qFx 'Shared\SG_x64.dll' "$pbp" &&
    grep -qFx 'Shared\DirectWaveCtEngine_x64.dll' "$pbp" &&
    grep -qFx 'Shared\REX Shared Library_x64.dll' "$pbp" &&
    ! grep -qFx 'Shared\Reverb_x64.dll' "$pbp" &&
    ! grep -qFx 'Shared\dsp_ippv2.dll' "$pbp" &&
    grep -qF 'export async function openProjectInDialog' "$top/tools/plugin-run/run.mjs" &&
    grep -qF 'formatRiffFailureDetail' "$top/tools/e2e/scenarios/regression/r15-riff-machine-open.mjs" &&
    grep -qF 'formatDemoOpenFailureNote' "$top/tools/e2e/scenarios/regression/r12-recent-persists.mjs" &&
    grep -qF 'export function extractPluginRunTargets' "$top/tools/harness-v2/pm-triage.mjs"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 11: agent-v2 agent step timeout-minutes=70, verify-engine-bundle dynamic ilsvg hex base, plugin-run cancelled-dialog retry + Generator scene(d), openSlotPicker retry, welcome-flow firstIdle boot diagnostics" "$(
  jq_ok=$(jq -r '[([.jobs.worker.steps[] | select(.id == "agent") | .["timeout-minutes"] == 70] | length == 1 and all), ([.jobs.worker.steps[] | select(.id == "judge") | .["timeout-minutes"] == 45] | length == 1 and all)] | all' "$T/agent-v2.yml.json")
  if [ "$jq_ok" = "true" ] &&
    grep -qF 'test("^ilsvg_x64\\.[0-9a-f]+\\.wasm$")' "$top/tools/harness-v2/verify-engine-bundle.sh" &&
    ! grep -qF 'ilsvg_x64.13480000.wasm' "$top/tools/harness-v2/verify-engine-bundle.sh" &&
    grep -qF 'export const EV_CHAN_TYPE = 21' "$top/tools/plugin-run/flp.mjs" &&
    grep -qF 'export const EV_NEW_CHAN = 64' "$top/tools/plugin-run/flp.mjs" &&
    grep -qF 'export function generatorPluginsOf' "$top/tools/plugin-run/flp.mjs" &&
    grep -qF 'export function renameGeneratorPlugin' "$top/tools/plugin-run/flp.mjs" &&
    grep -qF 'export const FILE_DLG_WAIT_STATE_EXPR' "$top/tools/plugin-run/run.mjs" &&
    grep -qF 'export const FILE_DLG_DIAG_EXPR' "$top/tools/plugin-run/run.mjs" &&
    grep -qF 'settledCancelled' "$top/tools/plugin-run/run.mjs" &&
    grep -qF "t.key.startsWith('generators.') ? 'generator' : 'effect'" "$top/tools/plugin-run/run.mjs" &&
    grep -qF 'no picker after' "$top/tools/e2e/lib/plugins.mjs" &&
    grep -qF 'export const BOOT_DIAG_EXPR' "$top/tools/smoke/welcome-flow.mjs" &&
    grep -qF 'export function formatBootFailureDetail' "$top/tools/smoke/welcome-flow.mjs" &&
    grep -qF 'export async function firstIdle' "$top/tools/smoke/welcome-flow.mjs"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 12: flp EV_NEW_PLUGIN(212) preserved + EV_PLUGIN_PARAMS(213) stripped (zero EV_PLUGIN_STATE), zero OTR createBrowserContext in plugin-run/welcome-flow, openProjectFile answered verification & file-open-demo diagnostics" "$(
  flpjs="$top/tools/plugin-run/flp.mjs"
  runjs="$top/tools/plugin-run/run.mjs"
  wfjs="$top/tools/smoke/welcome-flow.mjs"
  flowjs="$top/tools/e2e/lib/flow.mjs"
  fodjs="$top/tools/e2e/scenarios/smoke/file-open-demo.mjs"
  if grep -qF 'export const EV_NEW_PLUGIN = 212' "$flpjs" &&
    grep -qF 'export const EV_PLUGIN_PARAMS = 213' "$flpjs" &&
    grep -qF 'export const PLUGIN_KIND_NATIVE = 2' "$flpjs" &&
    grep -qF 'export function isNativePluginDescriptor' "$flpjs" &&
    ! grep -qF 'EV_PLUGIN_STATE' "$flpjs" &&
    ! grep -qF 'Target.createBrowserContext' "$runjs" &&
    ! grep -qF 'Target.createBrowserContext' "$wfjs" &&
    grep -qF 'Target.closeTarget' "$runjs" &&
    grep -qF 'Target.closeTarget' "$wfjs" &&
    grep -qF 'storageEstimate' "$runjs" &&
    grep -qF 'export const FILE_DLG_WAIT_STATE_EXPR' "$flowjs" &&
    grep -qF "postWs.lastOutcome === 'answered'" "$flowjs" &&
    grep -qF 'export function formatDemoOpenFailureNote' "$flowjs" &&
    grep -qF 'formatDemoOpenFailureNote' "$fodjs"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 13: prepare-worker-branch --allow-escape-sequences + allow_unchanged_pr_diff, model-router isCiRerunEligible, agent-v2 ci-rerun gate & post-branch place-plugin-dlls --root \$PWD (<=400 lines)" "$(
  pwb="$top/tools/harness-v2/prepare-worker-branch.sh"
  mrjs="$top/tools/harness-v2/model-router.mjs"
  lines=$(wc -l < "$WF/agent-v2.yml" | tr -d ' ')
  jq_ok=$(jq -r '
    .jobs.worker.steps as $s |
    ([$s[] | select(.id == "branch") | (.env.LAYER == "${{ steps.prep.outputs.layer }}") and ((.run // "") | contains("node \"$tm/tools/place-plugin-dlls.mjs\" --root \"$PWD\"") and contains("::warning::place-plugin-dlls"))] | length == 1 and all) and
    ([$s[] | select(.id == "agent") | (.env.ALLOW_UNCHANGED_PR_DIFF == "${{ steps.branch.outputs.allow_unchanged_pr_diff }}") and ((.run // "") | contains("-c core.attributesFile=/dev/null status --porcelain") and contains("${ALLOW_UNCHANGED_PR_DIFF:-false}") and contains("proceeding to judge"))] | length == 1 and all) and
    ([$s[] | select(.id == "judge") | (.if == null)] | length == 1 and all)
  ' "$AJ")
  if [ "$lines" -le 400 ] && [ "$jq_ok" = "true" ] &&
    grep -qF 'gh api --allow-escape-sequences "repos/$GH_REPO/actions/jobs/$job_id/logs"' "$pwb" &&
    grep -qF 'check-ci-rerun-eligible' "$pwb" &&
    grep -qF 'allow_unchanged_pr_diff=' "$pwb" &&
    grep -qF 'ALLOW_UNCHANGED_PR_DIFF="$allow_unchanged_pr_diff"' "$pwb" &&
    grep -qF 'export function isCiRerunEligible' "$mrjs" &&
    grep -qF "cmd === 'check-ci-rerun-eligible'" "$mrjs"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 14: plugin-run passes() + play-crash fail-capture, welcome-flow flowPasses() exit gate, boot-bundle cold STAND-IN parity, judge.sh widened ss-build regex" "$(
  runjs="$top/tools/plugin-run/run.mjs"
  wfjs="$top/tools/smoke/welcome-flow.mjs"
  bbjs="$top/tools/boot-check/boot-bundle.mjs"
  jdg="$top/guard/judge.sh"
  if grep -qF 'r.engineStop === null' "$runjs" &&
    grep -qF 'if (!passes(r)) ok = false;' "$runjs" &&
    ! grep -qF 'if (r.error !== null) ok = false;' "$runjs" &&
    grep -qF 'if (out.error !== null || !out.processed || out.engineStop !== null)' "$runjs" &&
    grep -qF 'export const flowPasses = (r) =>' "$wfjs" &&
    grep -qF 'r.startStalls === 0' "$wfjs" &&
    grep -qF 'if (results.length !== 4 || !results.every(flowPasses)) process.exitCode = 1;' "$wfjs" &&
    grep -qF "cold.standIn === true ? 'cold start: STAND-IN' : null" "$bbjs" &&
    grep -qF "'^(lift/crates/ss-build/|lift/plugins/|lift/harness/seeds/|inputs/plugin-|tools/plugin-layout/)'" "$jdg"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 15: r13 parkPointer hint stabilization (zero exclusion weakening), r15 Escape-only dismissPopups + post-settle focusDesktop + MENU_OPEN_ATTEMPTS=3, pm-triage & plan.md single-plugin M sizing for C-4" "$(
  r13="$top/tools/e2e/scenarios/regression/r13-settings-general-scroll.mjs"
  r15="$top/tools/e2e/scenarios/regression/r15-riff-machine-open.mjs"
  pmjs="$top/tools/harness-v2/pm-triage.mjs"
  plan="$top/pm-work/plan.md"
  if grep -qF 'export async function parkPointer' "$r13" &&
    grep -qF 'const excludedRects = measured ? [measured] : [];' "$r13" &&
    ! grep -qF 'topbarHintRect' "$r13" &&
    grep -qF 'export async function dismissPopups' "$r15" &&
    grep -qF 'const MENU_OPEN_ATTEMPTS = 3;' "$r15" &&
    grep -qF 'const clear = await dismissPopups(guest, { forceEscape: attempt > 1 });' "$r15" &&
    grep -qF '1 plugin per `M` Task' "$pmjs" &&
    grep -qF 'NOT multi-plugin C-4 batches' "$pmjs" &&
    grep -qF '1 プラグイン = 1 `M` タスク' "$plan" &&
    ! grep -qF '5〜6 件単位の非重複バッチ' "$plan" &&
    ! grep -qF 'プラグインのバッチ(型。mode: script)' "$plan"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 16: extractFailureLogExcerpt metadata filter & tail guard, judge.sh rustfmt pre-accept gate, llm-review/pm-triage/agent-v2 prompts, unified E2E demo-open hardening" "$(
  mrjs="$top/tools/harness-v2/model-router.mjs"
  jdg="$top/guard/judge.sh"
  lrjs="$top/tools/harness-v2/llm-review.mjs"
  pmjs="$top/tools/harness-v2/pm-triage.mjs"
  flowjs="$top/tools/e2e/lib/flow.mjs"
  fodjs="$top/tools/e2e/scenarios/smoke/file-open-demo.mjs"
  regc="$top/tools/e2e/scenarios/regression/common.mjs"
  r03="$top/tools/e2e/scenarios/regression/r03-open-demo-project.mjs"
  r12="$top/tools/e2e/scenarios/regression/r12-recent-persists.mjs"
  res1="$top/tools/e2e/scenarios/resilience/demo-open-replace-50.mjs"
  res2="$top/tools/e2e/scenarios/resilience/reload-then-open-project.mjs"
  res3="$top/tools/e2e/scenarios/resilience/stop-chord-tool.mjs"
  lines=$(wc -l < "$WF/agent-v2.yml" | tr -d ' ')
  if [ "$lines" -le 400 ] &&
    grep -qF 'LOG_ACTION_RUN_GROUP_RE' "$mrjs" &&
    grep -qF 'hasTrailingExit' "$mrjs" &&
    grep -qF 'cargo fmt --manifest-path lift/Cargo.toml --all -- --check' "$jdg" &&
    grep -qF 'cargo fmt --manifest-path lift/crates/ss-interp/Cargo.toml -- --check' "$jdg" &&
    grep -qF 'Base-Branch Code Verification Against Stale Findings' "$lrjs" &&
    grep -qF 'SHA-256 content signature stable for `hyb-cache`' "$pmjs" &&
    grep -qF 'NEVER background with & + PID-polling loops' "$WF/agent-v2.yml" &&
    grep -qF 'SHA-256 content signature for hyb-cache' "$WF/agent-v2.yml" &&
    grep -qF 'lastKind:' "$flowjs" &&
    grep -qF 'lastFiles:' "$flowjs" &&
    grep -qF 'lastBytes:' "$flowjs" &&
    grep -qF 'is in its memory' "$flowjs" &&
    grep -qF 'dismissProblemsOnWait = false' "$flowjs" &&
    grep -qF 'export const DEMO_OPEN_DIAG_EXPR' "$flowjs" &&
    grep -qF 'export function formatDemoOpenFailureNote' "$flowjs" &&
    ! grep -qF 'export function formatDemoOpenFailureNote' "$fodjs" &&
    ! grep -qF 'formatProjectNotOpenedNote' "$r12" &&
    grep -qF 'clearProblems(guest' "$regc" &&
    grep -qF 'dismissProblemsOnWait: true' "$r03" &&
    grep -qF 'formatDemoOpenFailureNote' "$r03" &&
    grep -qF 'dismissProblemsOnWait: true' "$r12" &&
    grep -qF 'formatDemoOpenFailureNote' "$r12" &&
    grep -qF 'dismissProblemsOnWait: true' "$res1" &&
    grep -qF 'dismissProblemsOnWait: true' "$res2" &&
    grep -qF 'dismissProblemsOnWait: true' "$res3"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 17: shared extractJudgeDiagnostics/formatAttemptFailureExcerpt, report setup-node + extract-judge-diag, pm-triage decompose excerpt, periodic re-decompose every 3 post-slow failures" "$(
  mrjs="$top/tools/harness-v2/model-router.mjs"
  rwa="$top/tools/harness-v2/report-worker-attempt.sh"
  rsr="$top/tools/harness-v2/run-select-and-route.sh"
  pmjs="$top/tools/harness-v2/pm-triage.mjs"
  lines=$(wc -l < "$WF/agent-v2.yml" | tr -d ' ')
  jq_ok=$(jq -r '[.jobs.report.steps[] | select(.uses == "actions/setup-node@v7.1.0" and (.with["node-version"] == 26 or .with["node-version"] == "26"))] | length == 1' "$AJ")
  if [ "$lines" -le 400 ] && [ "$jq_ok" = "true" ] &&
    grep -qF 'export const DECOMPOSE_RETRIGGER_INTERVAL = 3;' "$mrjs" &&
    grep -qF 'export function extractJudgeDiagnostics' "$mrjs" &&
    grep -qF 'export function formatAttemptFailureExcerpt' "$mrjs" &&
    grep -qF "cmd === 'extract-judge-diag'" "$mrjs" &&
    grep -qF 'substantiveFailuresSinceDecomposeRequest' "$mrjs" &&
    grep -qF 'extract-judge-diag "$art_dir/judge.txt"' "$rwa" &&
    grep -qF 'formatAttemptFailureExcerpt' "$pmjs" &&
    grep -qF 'post_comment_idempotent "$n" "<!-- harness-v2:decompose-request -->" "$RUN_URL"' "$rsr"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 18: rust-ss-build-v3 + hyb-cache-v3 exact-hit cargo skip (superseded mtime normalization deleted in Wave 30), plugin-run stop-address stderr + probe filtering, model-router composite stop dedupe" "$(
  pre="$top/tools/harness-v2/run-engine-pre.sh"
  runjs="$top/tools/plugin-run/run.mjs"
  mrjs="$top/tools/harness-v2/model-router.mjs"
  rew_lines=$(wc -l < "$top/.github/actions/restore-engine-worker/action.yml" | tr -d ' ')
  jq_ok=$(jq -s -r '
    .[0] as $set | .[1] as $sea | .[2] as $rew | .[3] as $dw |
    ([$set.runs.steps[] | select(.id == "rust-cache" and ((.with.key // "") | startswith("rust-ss-build-v3-")))] | .[0]) as $set_rc |
    ([$rew.runs.steps[] | select((.with.key // "") | startswith("rust-ss-build-v3-"))] | .[0]) as $rew_rc |
    ([$dw.runs.steps[] | select((.with.key // "") | startswith("rust-ss-build-v3-"))] | .[0]) as $dw_rc |
    ([$set.runs.steps[] | select((.env.RUST_CACHE_HIT // "") == "${{ steps.rust-cache.outputs.cache-hit }}" and ((.run // "") | contains("bash tools/harness-v2/run-engine-pre.sh")))] | length == 1) as $set_env_ok |
    ([$sea.runs.steps[] | select((.with.key // "") | startswith("hyb-cache-v3-"))] | .[0]) as $sea_hyb |
    ([$rew.runs.steps[] | select((.with.key // "") | startswith("hyb-cache-v3-"))] | .[0]) as $rew_hyb |
    [
      ($set_rc != null and $rew_rc != null and $dw_rc != null),
      ($set_rc.with.key == $rew_rc.with.key and $rew_rc.with.key == $dw_rc.with.key),
      ($set_rc.with.key | contains("'\''ci/external-installers.txt'\''")),
      $set_env_ok,
      ($sea_hyb != null and $rew_hyb != null),
      ($sea_hyb.with["restore-keys"] == "hyb-cache-v3-" and $rew_hyb.with["restore-keys"] == "hyb-cache-v3-"),
      ($sea_hyb.with.key == $rew_hyb.with.key),
      ([ $sea, $rew ] | tostring | test("hyb-cache-(?!v3)") | not),
      ([$rew.runs.steps[] | .run // ""] | join("\n") | contains("touch -d") | not)
    ] | all
  ' "$T/act-setup-engine-toolchain.json" "$T/act-setup-engine-assets.json" "$T/act-restore-engine-worker.json" "$T/act-deploy-worker.json")
  if [ "$rew_lines" -le 120 ] && [ "$jq_ok" = "true" ] &&
    grep -qF 'if [ "${RUST_CACHE_HIT:-}" = "true" ] && [ -x lift/target/release/ss-build ] && [ -x lift/target/release/ss-wasmgen ] && [ -x lift/target/release/ss-pe ] && [ -x lift/target/release/ss-decode ]; then' "$pre" &&
    ! grep -qF 'touch -d' "$pre" &&
    grep -qF 'export function formatEngineStopStderr' "$runjs" &&
    grep -qF 'export function selectFailEngineLogLines' "$runjs" &&
    grep -qF 'function engineStopDedupeKey' "$mrjs" &&
    grep -qF '== stop:(?!\s*returned from entry\b)|runtime message:(?!\s*first non-background pixel\b)|abort kind:|guest stack at rsp' "$mrjs"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 19: plugin-run EngineStop object formatting (zero string shim) + benign-only filedlg/act1-net/pixel filtering, model-router benign-only filedlg/act1-net filtering + act1NetDedupeKey, r21 openSettingsWithFocus 3-attempt pre-focus" "$(
  runjs="$top/tools/plugin-run/run.mjs"
  mrjs="$top/tools/harness-v2/model-router.mjs"
  r21="$top/tools/e2e/scenarios/regression/r21-welcome-ui-crash-crawl.mjs"
  if grep -qF 'PIXEL_EVIDENCE_RE' "$runjs" &&
    grep -qF 'filedlg:\s+THE\s+(?:SELECTION|SAVE TARGET)\s+WAS\s+(?:GIVEN BY THE HARNESS|MADE BY THE PERSON)\b' "$runjs" &&
    grep -qF 'fle:\s+act1-net\b.*(?:->\s*(?:handle\s+0x[0-9a-f]+|HTTP\s+2\d\d\b)|\tInternetOpenUrlW\t[^\n]*\theaders=(?:given|NULL)\tflags=(?:0x[0-9a-f]+|0)\b)' "$runjs" &&
    grep -qF 'stopObj?.stopLine' "$runjs" &&
    grep -qF 'stopLastEngine' "$runjs" &&
    ! grep -qF "typeof engineStop.stop === 'string'" "$runjs" &&
    grep -qF 'filedlg:\s+THE\s+(?:SELECTION|SAVE TARGET)\s+WAS\s+(?:GIVEN BY THE HARNESS|MADE BY THE PERSON)\b' "$mrjs" &&
    grep -qF 'fle:\s+act1-net\b.*(?:->\s*(?:handle\s+0x[0-9a-f]+|HTTP\s+2\d\d\b)|\tInternetOpenUrlW\t[^\n]*\theaders=(?:given|NULL)\tflags=(?:0x[0-9a-f]+|0)\b)' "$mrjs" &&
    grep -qF 'function act1NetDedupeKey' "$mrjs" &&
    grep -qF 'runtime message:\s+first non-background pixel\b' "$mrjs" &&
    grep -qF 'export const SETTINGS_OPEN_ATTEMPTS = 3;' "$r21" &&
    grep -qF 'export function pickMainFocusPoint' "$r21" &&
    grep -qF 'export async function openSettingsWithFocus' "$r21"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 20: model-router [err]-prefixed window/boot telemetry allowlist + two-tier crash priority (JUDGE_TIER1_FAIL_RE), plugin-run boot telemetry allowlist + deferred candidate fail capture (emitFailCapture/selectTargetAttempt)" "$(
  runjs="$top/tools/plugin-run/run.mjs"
  mrjs="$top/tools/harness-v2/model-router.mjs"
  if grep -qF 'JUDGE_BENIGN_WINDOW_BODY' "$mrjs" &&
    grep -qF 'JUDGE_BENIGN_BOOT_TELEMETRY_BODY' "$mrjs" &&
    grep -qF 'JUDGE_TIER1_FAIL_RE' "$mrjs" &&
    grep -qF 'holds\s+0\s+libc mutex\(es\);' "$mrjs" &&
    grep -qF 'when the surface of lid \d+ was made|after a write to lid \d+' "$mrjs" &&
    grep -qF 'S-draw-hidden' "$mrjs" &&
    grep -qF 'WM_DISPLAYCHANGE' "$mrjs" &&
    grep -qF 'holds\s+0\s+libc mutex\(es\);' "$runjs" &&
    grep -qF 'when the surface of lid \d+ was made|after a write to lid \d+' "$runjs" &&
    grep -qF 'export function emitFailCapture' "$runjs" &&
    grep -qF 'export async function selectTargetAttempt' "$runjs"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 22 (L-119): edge-triggered kill-switch resume governance + N1-A/N2-B/N2-D/N4-A/N5-A harness & workflow hardening" "$(
  amg="$top/tools/harness-v2/auto-merge-gate.mjs"
  rop="$top/tools/harness-v2/restack-open-prs.mjs"
  lrjs="$top/tools/harness-v2/llm-review.mjs"
  mat="$top/tools/harness-v2/mint-app-token.sh"
  stjs="$top/tools/select-targets.mjs"
  pbts="$top/pm-work/project-bridge/src/index.ts"
  ag_lines=$(wc -l < "$WF/agent-v2.yml" | tr -d ' ')
  eb_lines=$(wc -l < "$WF/engine-build.yml" | tr -d ' ')
  jq_ok=$(jq -s -r '
    .[0] as $ag | .[1] as $eb |
    [
      ($ag.jobs.worker["timeout-minutes"] == 135),
      ([$ag.jobs["open-pr"].steps[] | (.run // "") | select(contains("git push")) | contains("git merge-tree --write-tree \"origin/$BASE_BRANCH\" HEAD") and contains("[ \"$mt_rc\" -eq 1 ]") and contains("<!-- harness-v2:restack-conflict pr=#$pr_num -->")] | (length == 1) and all),
      ($eb.jobs["restack-children"].concurrency == "restack-children"),
      (($eb.concurrency["cancel-in-progress"] // "") | (contains("push") | not))
    ] | all
  ' "$AJ" "$T/engine-build.yml.json")
  lr_order_ok=$(node --input-type=module -e '
    import fs from "node:fs";
    const s = fs.readFileSync(process.argv[1], "utf8");
    const iFn = s.indexOf("export function extractLinkedIssueNumber");
    const body = s.slice(iFn, iFn + 450);
    const iBranch = body.indexOf("^agent\\/issue-");
    const iClose = body.indexOf("closes|fixes|resolves");
    console.log(iBranch > 0 && iClose > iBranch);
  ' "$lrjs")
  if [ "$ag_lines" -le 400 ] && [ "$eb_lines" -le 365 ] && [ "$jq_ok" = "true" ] && [ "$lr_order_ok" = "true" ] &&
    bash -n "$mat" &&
    grep -qF 'export function isLlmReviewCheck' "$amg" &&
    grep -qF 'export function autoMergeExitCode' "$amg" &&
    grep -qF 'HOLD_MERGE_LABEL' "$rop" &&
    grep -qF 'export function isStuckWorkerConflict' "$rop" &&
    ! grep -qF "'hold-merge'" "$rop" &&
    ! grep -qF 'isStuckArmedConflict' "$rop" &&
    grep -qF 'openBaseRefs' "$rop" &&
    grep -qF 'node "$script_dir/mint-app-token.mjs"' "$mat" &&
    ! grep -qF 'botid' "$mat" &&
    grep -qF 'DEFAULT_RETRY_DELAYS_MS = [2000, 4000, 8000, 12000]' "$top/tools/harness-v2/mint-app-token.mjs" &&
    grep -qF 'isTriggerSuperseded(comments, ctx.triggerCommentId, { sendback })' "$stjs" &&
    ! grep -qE 'KILL_SWITCH_KV\??\.(put|delete)' "$pbts" &&
    grep -qE $'^L-119\t2026-12-07\t' "$top/pm-work/ledger/instructions.tsv" &&
    grep -qF 'L-119' "$top/AGENTS.md" &&
    grep -qF 'BRIDGE_STATE_KV' "$top/AGENTS.md" &&
    grep -qF 'reconcileKillSwitchResume' "$top/AGENTS.md" &&
    grep -qF 'L-119' "$top/pm-work/AGENTS.md" &&
    grep -qF 'BRIDGE_STATE_KV' "$top/pm-work/AGENTS.md" &&
    grep -qF 'L-119' "$top/docs/HARNESS_V2.md" &&
    grep -qF 'Wave 22' "$top/docs/HARNESS_V2.md"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 24 (L-121/L-122): pm-triage canonical action=apply, zero inferHotFileBlockers, trusted Task unblocks & preflighted splits with inherited target blockers + drop_target_blockers, pm-decomposed protection, collect-closed & collect-open-prs, Backlog Health Audit (<=160 lines), L-121/L-122 governance docs" "$(
  pmjs="$top/tools/harness-v2/pm-triage.mjs"
  pm_lines=$(wc -l < "$WF/pm-triage.yml" | tr -d ' ')
  pm_jq=$(jq -r '
    ([.jobs["pm-plan"].steps[] | .run // ""] | join("\n")) as $runs |
    [
      ($runs | contains("pm-triage.mjs collect-closed")),
      ($runs | contains("pm-triage.mjs collect-open-prs")),
      ($runs | contains("(.action == \"apply\") and (((.issues|length) + (.unblocks|length) + (.splits|length)) > 0)")),
      ($runs | contains("issues:((.issues//[])|length)") and contains("((.splits//[])[].replacements//[])[].title")),
      ($runs | contains("\"$action\" = \"create\"") | not),
      (.jobs["pm-apply"]["timeout-minutes"] >= 20)
    ] | all
  ' "$PMJ")
  if [ "$pm_lines" -le 160 ] && [ "$pm_jq" = "true" ] &&
    ! grep -qF 'inferHotFileBlockers' "$pmjs" &&
    grep -qF 'export function extractPmDecomposedPrereqs(' "$pmjs" &&
    grep -qF 'drop_target_blockers' "$pmjs" &&
    grep -qF 'HARNESS_COMMENT_MARKER_RE' "$pmjs" &&
    grep -qF 'mutually independent' "$pmjs" &&
    grep -qF 'compensateCreatedReplacements' "$pmjs" &&
    grep -qF "export const PM_SPLIT_ABORTED_MARKER_PREFIX = '<!-- harness-v2:pm-split-aborted';" "$pmjs" &&
    grep -qF 'export const PM_SPLIT_ABORTED_RE =' "$pmjs" &&
    grep -qF 'export function extractAbortedSplitTarget(' "$pmjs" &&
    ! grep -qF 'supersededSplitExemption' "$pmjs" &&
    ! grep -qF 'reviewDecision' "$pmjs" &&
    ! grep -qF 'isPrApprovedLive' "$pmjs" &&
    ! grep -qE "action\s*(===|!==|:)\s*'create'" "$pmjs" &&
    grep -qF "export const PM_UNBLOCKED_MARKER_PREFIX = '<!-- harness-v2:pm-unblocked';" "$pmjs" &&
    grep -qF "export const PM_SPLIT_MARKER_PREFIX = '<!-- harness-v2:pm-split';" "$pmjs" &&
    grep -qF "export const PM_SPLIT_CHILD_MARKER_PREFIX = '<!-- harness-v2:pm-split-from';" "$pmjs" &&
    grep -qF 'export const MAX_UNBLOCKS_PER_RUN = 15;' "$pmjs" &&
    grep -qF 'export const MAX_SPLITS_PER_RUN = 5;' "$pmjs" &&
    grep -qF 'export const MAX_GITHUB_ISSUE_BODY_CHARS = 65536;' "$pmjs" &&
    grep -qF 'PM_SPLIT_SUPERSEDED_RE' "$pmjs" &&
    grep -qF 'blockingTruncated' "$pmjs" &&
    grep -qF 'issueType { name }' "$pmjs" &&
    grep -qF 'author { login __typename }' "$pmjs" &&
    grep -qF 'states: CLOSED, first: 100' "$pmjs" &&
    grep -qF 'closedAt' "$pmjs" &&
    grep -qF 'export function detectBacklogAlerts(' "$pmjs" &&
    grep -qF 'export function isSupersededSplitMonolith(' "$pmjs" &&
    grep -qF 'export function collectOpenPrs(' "$pmjs" &&
    grep -qF "if (cmd === 'collect-closed')" "$pmjs" &&
    grep -qF "if (cmd === 'collect-open-prs')" "$pmjs" &&
    grep -qE $'^L-121\t2026-12-08\t' "$top/pm-work/ledger/instructions.tsv" &&
    grep -qE $'^L-122\t2026-12-08\t' "$top/pm-work/ledger/instructions.tsv" &&
    grep -qF 'L-121' "$top/pm-work/AGENTS.md" &&
    grep -qF 'L-122' "$top/pm-work/AGENTS.md" &&
    grep -qF '非常用ブレーキ' "$top/pm-work/AGENTS.md" &&
    grep -qF '通常のハーネス PR 開発' "$top/pm-work/AGENTS.md" &&
    grep -qF 'L-121' "$top/AGENTS.md" &&
    grep -qF 'L-122' "$top/AGENTS.md" &&
    grep -qF 'L-121' "$top/docs/HARNESS_V2.md" &&
    grep -qF 'L-122' "$top/docs/HARNESS_V2.md"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 25/29/L-133 (L-123/L-124/L-125/L-133): setup-external-extra & restore-external-extra per-group --keys cache parity (5 groups, <=120 lines), merge_group/worker isolation, ci/external-extra.tsv (22 locked rows), detectExternalGroups, and L-123/L-124/L-125/L-133 governance sync" "$(
  see_lines=$(wc -l < "$ACT/setup-external-extra/action.yml" | tr -d ' ')
  ree_lines=$(wc -l < "$ACT/restore-external-extra/action.yml" | tr -d ' ')
  eb_lines=$(wc -l < "$WF/engine-build.yml" | tr -d ' ')
  ag_lines=$(wc -l < "$WF/agent-v2.yml" | tr -d ' ')
  plan_chars=$(wc -m < "$top/pm-work/plan.md" | tr -d ' ')
  jq_ok=$(jq -s -r '
    .[0] as $see | .[1] as $ree | .[2] as $eb | .[3] as $ag |
    ([$see.runs.steps[] | select(.uses == "runs-on/cache/save@v5.0.7") | {path: .with.path, key: .with.key}]) as $saved |
    ([$see.runs.steps[] | select(.uses == "runs-on/cache/restore@v5.0.7" and .with["lookup-only"] == true) | {path: .with.path, key: .with.key}]) as $lookup |
    ([$ree.runs.steps[] | select(.uses == "runs-on/cache/restore@v5.0.7") | {path: .with.path, key: .with.key, rk: (.with["restore-keys"] // null)}]) as $restored |
    [
      ($see.inputs["r2-art-key-id"].required == false and $see.inputs["r2-art-secret-key"].required == false),
      ([$see.runs.steps[] | select(.id == "extra-keys" and ((.run // "") | test("tools/harness-v2/extract-external-extra\\.sh\"? --keys")) and ((.env // {}) | length == 0))] | length == 1),
      (($saved | length) == 5 and ($lookup | length) == 5 and $saved == $lookup),
      ([$saved[] | (.key | contains("steps.extra-keys.outputs.") and (contains("ci/artifacts.lock") | not) and (contains("ci/external-extra.tsv") | not))] | all),
      ([$see.runs.steps[] | ((.if // "") | contains("github.event_name != '\''merge_group'\''"))] | all),
      ($see.runs.steps | ([to_entries[] | select(.value.uses == "runs-on/cache/save@v5.0.7") | .key] | max) as $last_save | ([to_entries[] | select((.value.run // "") | contains("rm -rf lift/out-app/external-extra")) | .key]) as $rm | (($rm | length) == 1 and $last_save != null and $rm[0] > $last_save)),
      (($ree | tostring) | test("R2_ARTIFACT_|r2-art|GH_APP_|runs-on/cache@|runs-on/cache/save|aws[[:space:]]+s3") | not),
      ([$ree.runs.steps[] | select(.id == "extra-keys" and ((.env // {}) | length == 0) and ((.run // "") | contains("ACTIONS_ID_TOKEN_REQUEST_TOKEN") and contains("ACTIONS_ID_TOKEN_REQUEST_URL") and contains("tools/harness-v2/extract-external-extra.sh --keys")))] | length == 1),
      (($restored | length) == 5 and ($restored | all(.rk == null)) and ([$restored[] | {path, key}] == $saved)),
      ([$ree.runs.steps[] | select(.run != null and .id != "extra-keys") | ((.env // {}) | length == 0) and (.run | contains("ACTIONS_ID_TOKEN_REQUEST_TOKEN") and contains("ACTIONS_ID_TOKEN_REQUEST_URL") and contains("restore-external-extra: exact-key cache miss") and contains("exit 1"))] | (length == 1) and all),
      ([$ree.runs.steps[] | select(.run != null)] | length == 2),
      ([$eb.jobs["build-engine"].steps[] | select(.uses == "$/.github/actions/setup-external-extra") | ((.with["r2-art-key-id"] // "") | contains("github.event_name != '\''merge_group'\''")) and ((.with["r2-art-secret-key"] // "") | contains("github.event_name != '\''merge_group'\''"))] | (length == 1) and all),
      ($eb.jobs["build-engine"].steps | (map(.uses == "$/.github/actions/setup-external-extra") | index(true)) as $s | (map(.uses == "$/.github/actions/setup-engine-toolchain") | index(true)) as $t | ($s != null and $t != null and $s < $t)),
      ([$ag.jobs.worker.steps[] | select(.uses == "$/.github/actions/restore-external-extra") | ((.if // "") | contains("steps.prep.outputs.layer == '\''engine'\''") and contains("steps.prep.outputs.external_groups != '\'''\''")) and ((.with | keys | sort) == ["groups","r2-key-id","r2-secret-key"])] | (length == 1) and all),
      ($ag.jobs.worker.steps | (map(.id == "prep") | index(true)) as $p | (map(.uses == "$/.github/actions/restore-external-extra") | index(true)) as $e | (map(.uses == "$/.github/actions/restore-engine-worker") | index(true)) as $r | ($p != null and $e != null and $r != null and $p < $e and $e < $r))
    ] | all
  ' "$T/act-setup-external-extra.json" "$T/act-restore-external-extra.json" "$T/engine-build.yml.json" "$T/agent-v2.yml.json")
  scan_rc=$(cd "$top" && bash guard/scan.sh ci/artifacts.lock ci/external-extra.tsv tools/harness-v2/extract-external-extra.sh tools/external-inputs/xxhash.mjs tools/external-inputs/inno.mjs tools/external-inputs/sevenzip.mjs tools/external-inputs/extract.mjs .github/actions/setup-external-extra/action.yml .github/actions/restore-external-extra/action.yml pm-work/findings/v1-inventory-and-l037-archive.md >/dev/null 2>&1; echo $?)
  tsv_rows=$(awk -F'\t' 'NR==FNR { if (!/^#/ && NF>=4) lock[$1]=$2; next } !/^#/ && NF > 0 { if (NF != 5 || $2 !~ /^(small|massive-xl|kilohearts|bundles|softube)$/ || $3 !~ /^installers\// || substr($3, length($3), 1) == "/" || $4 !~ /^[1-9][0-9]*$/ || lock[$3] != $4) { err=1; exit 1 } c++ } END { if (err) exit 1; print c+0 }' "$top/ci/artifacts.lock" "$top/ci/external-extra.tsv" 2>/dev/null || echo 0)
  keys_out=$(cd "$top" && bash tools/harness-v2/extract-external-extra.sh --keys 2>/dev/null || true)
  keys_ok=$(printf '%s\n' "$keys_out" | awk -F= 'NF == 2 && $1 ~ /^(small|massive_xl|kilohearts|bundles|softube)$/ && length($2) == 64 && $2 ~ /^[0-9a-f]+$/ && !seen[$1]++ { c++ } END { print (NR == 5 && c == 5) ? "true" : "false" }')
  if [ "$see_lines" -le 120 ] && [ "$ree_lines" -le 120 ] && [ "$eb_lines" -le 365 ] && [ "$ag_lines" -le 400 ] && [ "$plan_chars" -le 40000 ] && [ "$jq_ok" = "true" ] && [ "$scan_rc" -eq 0 ] && [ "$tsv_rows" -eq 22 ] && [ "$keys_ok" = "true" ] &&
    ! grep -qE 'BOOTSTRAP|LOCK_ROW|lock-verified: false' "$top/tools/harness-v2/extract-external-extra.sh" &&
    grep -qF 'export function detectExternalGroups(' "$top/tools/harness-v2/model-router.mjs" &&
    grep -qF 'export function lockKeyForName(' "$top/tools/external-inputs/extract.mjs" &&
    grep -qE $'^L-123\t2026-12-09\t' "$top/pm-work/ledger/instructions.tsv" &&
    grep -qE $'^L-124\t2026-12-09\t' "$top/pm-work/ledger/instructions.tsv" &&
    grep -qE $'^L-125\t2026-12-12\t' "$top/pm-work/ledger/instructions.tsv" && grep -qE $'^L-133\t2026-12-16\t' "$top/pm-work/ledger/instructions.tsv" &&
    grep -qF 'L-123' "$top/AGENTS.md" && grep -qF 'L-124' "$top/AGENTS.md" && grep -qF 'L-125' "$top/AGENTS.md" && grep -qF 'L-133' "$top/AGENTS.md" &&
    grep -qF 'L-123' "$top/pm-work/AGENTS.md" && grep -qF 'L-124' "$top/pm-work/AGENTS.md" && grep -qF 'L-125' "$top/pm-work/AGENTS.md" && grep -qF 'L-133' "$top/pm-work/AGENTS.md" &&
    grep -qF 'L-123' "$top/docs/HARNESS_V2.md" && grep -qF 'L-124' "$top/docs/HARNESS_V2.md" && grep -qF 'L-125' "$top/docs/HARNESS_V2.md" && grep -qF 'L-133' "$top/docs/HARNESS_V2.md" &&
    grep -qF 'L-123' "$top/pm-work/plan.md" && grep -qF 'L-124' "$top/pm-work/plan.md" && grep -qF 'L-125' "$top/pm-work/plan.md" && grep -qF 'L-133' "$top/pm-work/plan.md"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 26a (P1-4/P1-5/P1-6/P2-7): pm-triage --slurpfile decompose.json (<=160 lines, 512KB argv-safe), agent-v2 closed-issue guard (<=400 lines), bridge 499/5xx retry + smart dequeued recheck + closed-issue PR guard" "$(
  pm_lines=$(wc -l < "$WF/pm-triage.yml" | tr -d ' ')
  ag_lines=$(wc -l < "$WF/agent-v2.yml" | tr -d ' ')
  pbts="$top/pm-work/project-bridge/src/index.ts"
  jq_ok=$(jq -s -r '
    .[0] as $pm | .[1] as $ag |
    ([$pm.jobs["pm-plan"].steps[] | .run // ""] | join("\n")) as $pm_runs |
    ([$ag.jobs["open-pr"].steps[] | (.run // "") | select(contains("git push"))][0] // "") as $op_run |
    ([$ag.jobs["diff-review"].steps[] | select(.id == "review") | .run // ""][0] // "") as $dr_run |
    ([$ag.jobs.report.steps[] | (.run // "") | select(contains("report-worker-attempt.sh"))][0] // "") as $rp_run |
    [
      ($pm_runs | contains("collect-decompose \"$GH_REPO\" \"$ISSUE_NUM\" \"$GITHUB_EVENT_PATH\" > \"$RUNNER_TEMP/decompose.json\"")),
      ($pm_runs | contains("--slurpfile decomposeTarget \"$RUNNER_TEMP/decompose.json\"")),
      ($pm_runs | contains("decomposeTarget: $decomposeTarget[0]")),
      ($pm_runs | contains("--argjson decomposeTarget") | not),
      ($pm_runs | contains("--slurpfile triggerPr \"$RUNNER_TEMP/trigger-pr.json\"")),
      ($pm_runs | contains("--argjson triggerPr") | not),
      ($op_run | contains("issue_state=$(jq -r '\''.state // \"\"'\'' <<<\"$issue_json\")") and contains("if [ \"$issue_state\" != \"open\" ]; then") and (index("if [ \"$issue_state\" != \"open\" ]") < index("git push")) and (index("if [ \"$issue_state\" != \"open\" ]") < index("gh pr create"))),
      ($dr_run | contains("issue_state=$(jq -r '\''.state // \"\"'\'' <<<\"$issue_json\")") and contains("if [ \"$issue_state\" != \"open\" ]; then")),
      ($rp_run | contains(".state // \"\"") and contains("2>/dev/null || true") and contains("if [ \"$st\" = \"closed\" ]; then") and contains("skipping outcome comment"))
    ] | all
  ' "$PMJ" "$AJ")
  big_dir="$T/p1-4-big"
  mkdir -p "$big_dir"
  node -e 'const fs=require("node:fs");fs.writeFileSync(process.argv[1],JSON.stringify({number:1790,comments:Array.from({length:250},(_,i)=>({body:"x".repeat(2200)+i}))}));' "$big_dir/decompose.json"
  printf 'null\n' > "$big_dir/trigger-pr.json"; printf '[]\n' > "$big_dir/open.json"; printf '[]\n' > "$big_dir/closed.json"; printf '[]\n' > "$big_dir/prs.json"; : > "$big_dir/commits.txt"
  slurp_ok=$(jq -n --arg trigger "decompose-request on issue #1790" --slurpfile triggerPr "$big_dir/trigger-pr.json" --slurpfile decomposeTarget "$big_dir/decompose.json" --slurpfile open "$big_dir/open.json" --slurpfile closed "$big_dir/closed.json" --slurpfile prs "$big_dir/prs.json" --rawfile recentCommits "$big_dir/commits.txt" '{trigger: $trigger, triggerPr: $triggerPr[0], decomposeTarget: $decomposeTarget[0], openIssues: $open[0], closedIssues: $closed[0], openPrs: $prs[0], recentMainCommits: $recentCommits}' | jq -r '(.triggerPr == null) and (.decomposeTarget.number == 1790) and ((.decomposeTarget.comments | length) == 250)' 2>/dev/null || echo false)
  if [ "$pm_lines" -le 160 ] && [ "$ag_lines" -le 400 ] && [ "$jq_ok" = "true" ] && [ "$slurp_ok" = "true" ] &&
    grep -qF 'export function closeOrphanPrIfIssueClosed(' "$top/tools/harness-v2/auto-merge-gate.mjs" &&
    grep -qF 'closeOrphanPrIfIssueClosed' "$top/tools/harness-v2/restack-open-prs.mjs" &&
    grep -qF 'TRANSIENT_HTTP_STATUSES' "$pbts" &&
    grep -qF 'agent-pr-opened-closed-issue-guard' "$pbts" &&
    grep -qF 'close-orphan-pr-if-issue-closed' "$pbts"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 26b: hyb-cache fail-closed .n.tsv persistence + scoped artifacts.lock keys + offline place-plugin-dlls (merge_group immune to plugin & external-extra merges)" "$(
  jq_ok=$(jq -s -r '
    .[0] as $sea | .[1] as $rew | .[2] as $sde | .[3] as $e2e | .[4] as $pg | .[5] as $set |
    def key_for($doc; $p): ([$doc.runs.steps[] | select(.with.path? == $p) | .with.key] | .[0]);
    def rk_for($doc; $p): ([$doc.runs.steps[] | select(.with.path? == $p) | (.with["restore-keys"] // null)] | .[0]);
    (key_for($sea; "lift/out-app/host")) as $k_host |
    (key_for($sea; "lift/out-app/host-extra/resources")) as $k_res |
    (key_for($sea; "lift/out-app/host-extra/plugins")) as $k_plug |
    (key_for($sea; "lift/out-app/external")) as $k_ext |
    (key_for($sea; "lift/out-app/host-extra/resources/Data/Demo projects")) as $k_demo |
    (key_for($sea; "lift/out-app/.br-cache")) as $k_br |
    [
      ([$sea, $rew, $sde, $e2e, $pg] | all(
        [.runs.steps[] | select(.id == "lock-keys" and ((.run // "") | test("tools/harness-v2/run-engine-assets\\.sh\"? --keys")) and ((.env // {}) | length == 0))] | length == 1
      )),
      ($k_host | startswith("host-${{ steps.lock-keys.outputs.fl }}-${{ steps.lock-keys.outputs.host_plugins }}-") and (contains("ci/artifacts.lock") | not)),
      ($k_res | startswith("extra-resources-${{ steps.lock-keys.outputs.fl }}-") and (contains("ci/artifacts.lock") | not)),
      ($k_plug | startswith("plugin-builtin-${{ steps.lock-keys.outputs.fl }}-") and (contains("ci/artifacts.lock") | not)),
      ($k_ext | startswith("external-${{ steps.lock-keys.outputs.ext }}-") and (contains("ci/artifacts.lock") | not)),
      ($k_demo | startswith("demo-${{ steps.lock-keys.outputs.fl }}-") and (contains("ci/artifacts.lock") | not)),
      ([$sea, $rew, $sde] | all(
        (key_for(.; "lift/out-app/host") == $k_host and rk_for(.; "lift/out-app/host") == null) and
        (key_for(.; "lift/out-app/host-extra/resources") == $k_res and rk_for(.; "lift/out-app/host-extra/resources") == null) and
        (key_for(.; "lift/out-app/host-extra/plugins") == $k_plug and rk_for(.; "lift/out-app/host-extra/plugins") == null) and
        (key_for(.; "lift/out-app/external") == $k_ext and rk_for(.; "lift/out-app/external") == null) and
        (key_for(.; "lift/out-app/.br-cache") == $k_br)
      )),
      ([$sde, $e2e, $pg] | all(key_for(.; "lift/out-app/host-extra/resources/Data/Demo projects") == $k_demo)),
      ([$sea, $rew, $sde, $e2e, $pg] | [.[].runs.steps[] | (.with.key // ""), (.with["restore-keys"] // "")] | tostring | contains("ci/artifacts.lock") | not),
      ([$set, $sde] | all(
        .runs.steps as $st |
        ($st | map(.id != "lock-keys" and ((.run // "") | contains("run-engine-assets.sh"))) | index(true)) as $ex |
        ($st | map((.run // "") | test("test -d lift/out-app/host-extra/plugins && node (\"\\$tm/)?tools/place-plugin-dlls\\.mjs\"?( --root \"\\$PWD\")? --strict")) | index(true)) as $pl |
        ($ex != null and $pl != null and $ex < $pl and (($st[$pl].env // {}) | length == 0))
      ))
    ] | all
  ' "$T/act-setup-engine-assets.json" "$T/act-restore-engine-worker.json" "$T/act-setup-dependabot-engine.json" "$T/act-run-e2e.json" "$T/act-run-perf-gate.json" "$T/act-setup-engine-toolchain.json")
  if [ "$jq_ok" = "true" ] &&
    grep -qF 'is_nonempty_file(&cache_oz) && is_nonempty_file(&cache_report)' "$top/lift/crates/ss-wasmgen/src/hybrid.rs" &&
    grep -qF '.n.tsv' "$top/lift/crates/ss-wasmgen/src/hybrid.rs" &&
    grep -qF 'no n-*.tsv reports found' "$top/lift/crates/ss-build/src/main.rs"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 27a: zero botid downloads (direct node:crypto App token minting), buffered gh_api_retry + REST/?since= comments, select-targets 5x retry, and oc-bridge checks-pending settle + >1000/>2100-comment cliff elimination" "$(
  mat_sh="$top/tools/harness-v2/mint-app-token.sh"
  mat_js="$top/tools/harness-v2/mint-app-token.mjs"
  rwa="$top/tools/harness-v2/report-worker-attempt.sh"
  rsr="$top/tools/harness-v2/run-select-and-route.sh"
  stjs="$top/tools/select-targets.mjs"
  pbts="$top/pm-work/project-bridge/src/index.ts"
  if ! grep -rqE 'botid|pycabbage/botid' "$WF" "$top/tools/harness-v2" &&
    bash -n "$mat_sh" && bash -n "$rwa" && bash -n "$rsr" &&
    grep -qF "from 'node:crypto'" "$mat_js" &&
    grep -qF 'createPrivateKey' "$mat_js" &&
    grep -qF 'DEFAULT_RETRY_DELAYS_MS = [2000, 4000, 8000, 12000]' "$mat_js" &&
    grep -qF 'cred-helper.sh' "$mat_js" &&
    grep -qF "'tools/harness-v2/mint-app-token.mjs'" "$top/tools/harness-v2/auto-merge-gate.mjs" &&
    ! grep -qE 'gh_api_retry[^|]*\|[[:space:]]*jq' "$rwa" "$rsr" &&
    ! grep -qF 'gh issue comment' "$rwa" "$rsr" &&
    grep -qF 'gh api -X POST "repos/$GH_REPO/issues/$issue_num/comments" -f body="$body"' "$rwa" &&
    grep -qF 'gh api -X POST "repos/$GH_REPO/issues/$issue_num/comments" -f body="$body"' "$rsr" &&
    grep -qF 'comments?since=${since_ts}&per_page=100' "$rwa" &&
    grep -qF 'comments?since=${since_ts}&per_page=100' "$rsr" &&
    grep -qF 'delays=(2 4 8 15 30 45 60)' "$rwa" &&
    grep -qF 'delays=(2 4 8 15 30 45 60)' "$rsr" &&
    grep -qF 'export function execGhWithRetry(' "$stjs" &&
    grep -qF 'export function isTransientGhError(' "$stjs" &&
    grep -qF 'export function computeTriggerSinceIso(' "$stjs" &&
    grep -qF 'CHECK_SUITE_SETTLE_DELAYS_MS = [1500, 3000]' "$pbts" &&
    grep -qF 'fetchCheckSuiteRunsSettled' "$pbts" &&
    grep -qF 'fetchIssueRestCommentsSince' "$pbts" &&
    grep -qF 'needsCommentPagination' "$pbts" &&
    grep -qF 'tailVerified' "$pbts" &&
    grep -qF 'pmDecomposedVerified' "$pbts" &&
    grep -qF 'mint-app-token.mjs' "$top/AGENTS.md" &&
    grep -qF 'Wave 27a' "$top/docs/HARNESS_V2.md" &&
    grep -qF 'mint-app-token.mjs' "$top/pm-work/AGENTS.md"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 28a: oc-bridge pull_request.dequeued same-SHA escalation (MAX_MQ_RECHECK_PER_SHA=1, source=dequeued, >1000-comment safe) & prepare-worker-branch up-to-date merge recovery" "$(
  pbts="$top/pm-work/project-bridge/src/index.ts"
  pwb="$top/tools/harness-v2/prepare-worker-branch.sh"
  dpjs="$top/tools/harness-v2/dependabot-pr.mjs"
  mrjs="$top/tools/harness-v2/model-router.mjs"
  if bash -n "$pwb" &&
    grep -qF 'export const MAX_MQ_RECHECK_PER_SHA = 1;' "$pbts" &&
    grep -qF 'dequeuedAutoMergeRecheckCount' "$pbts" &&
    grep -qF 'latestDequeuedAutoMergeRecheckMs' "$pbts" &&
    grep -qF 'source=dequeued -->' "$pbts" &&
    grep -qF 'mqSameShaEscalation: true' "$pbts" &&
    grep -qF '(?: source=dequeued)?' "$dpjs" &&
    grep -qF 'export function isUpToDateMergeConflictRecovery(' "$mrjs" &&
    grep -qF "cmd === 'check-up-to-date-merge-recovery'" "$mrjs" &&
    grep -qF 'git merge-base --is-ancestor "$base_sha" "$prior_sha"' "$pwb" &&
    grep -qF 'check-up-to-date-merge-recovery' "$pwb" &&
    grep -qF 'gh run list --event merge_group' "$pwb" &&
    grep -qF 'Wave 28a' "$top/docs/HARNESS_V2.md" &&
    grep -qF 'Wave 28a' "$top/pm-work/AGENTS.md"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 30: prune-to-active-set (pack-assets, ss-wasmgen SHA-256 exe_sig + hyb-cache-v3, ss-build obj-cache), merge_group/main-only save-engine-caches, br-cache-v2, and engine-bundle-pr- key split + quarantine exact lookup" "$(
  eb_lines=$(wc -l < "$WF/engine-build.yml" | tr -d ' ')
  qr_lines=$(wc -l < "$WF/quarantine.yml" | tr -d ' ')
  sea_lines=$(wc -l < "$ACT/setup-engine-assets/action.yml" | tr -d ' ')
  sec_lines=$(wc -l < "$ACT/save-engine-caches/action.yml" | tr -d ' ')
  rew_lines=$(wc -l < "$ACT/restore-engine-worker/action.yml" | tr -d ' ')
  legacy_hits=$(grep -rnE 'br-cache-v1|hyb-cache-v2' "$WF"/*.yml "$ACT"/*/action.yml | wc -l | tr -d ' ')
  jq_ok=$(jq -s -r '
    .[0] as $eb | .[1] as $set | .[2] as $sea | .[3] as $sec | .[4] as $rew | .[5] as $sde | .[6] as $qr | .[7] as $e2e |
    ([$set.runs.steps[] | select(.uses == "runs-on/cache/restore@v5.0.7") | {path: .with.path, key: .with.key}]) as $set_mut |
    ([$sea.runs.steps[] | select(.uses == "runs-on/cache/restore@v5.0.7") | {path: .with.path, key: .with.key}]) as $sea_mut |
    ([$set_mut[], $sea_mut[]]) as $all_mut |
    ([$sec.runs.steps[] | select(.uses == "runs-on/cache/save@v5.0.7" and .with.path != "lift/out-app/bundle") | {path: .with.path, key: .with.key}]) as $saved_mut |
    ([$rew.runs.steps[] | select(.uses == "runs-on/cache/restore@v5.0.7") | {path: .with.path, key: .with.key}]) as $rew_all |
    $eb.jobs["build-engine"].steps as $bs |
    ($bs | map(.id == "fn") | index(true)) as $fn_i |
    ($bs | map(.uses == "$/.github/actions/save-engine-caches") | index(true)) as $sv_i |
    ([$qr.jobs.quarantine.steps[] | select(.id == "pr-bundle") | .with.key][0] // "") as $qr_pr_key |
    ([$e2e.runs.steps[] | select(.uses == "runs-on/cache/restore@v5.0.7" and .with.path == "${{ inputs.bundle-paths }}") | .with.key][0] // "") as $e2e_key |
    [
      (($set_mut | length) == 1),
      (($sea_mut | length) == 5),
      ([$set.runs.steps[] | select(.uses == "runs-on/cache@v5.0.7") | .with.path] == ["${{ runner.temp }}/wasm-tc"]),
      ([$sea.runs.steps[] | select(.uses == "runs-on/cache@v5.0.7") | .with.path] | sort == ["lift/out-app/external","lift/out-app/host","lift/out-app/host-extra/plugins","lift/out-app/host-extra/resources","lift/out-app/host-extra/resources/Data/Demo projects"]),
      ($sea.inputs | to_entries | length == 4 and all((.value.description // "") != "")),
      ($set.runs.steps | any(.name == "Place builtin plugin DLLs & data from host-extra/plugins")),
      (($saved_mut | length) == 6 and $saved_mut == $all_mut),
      ([$sec.runs.steps[] | select(.uses != null and .with.path != "lift/out-app/bundle") | (.uses == "runs-on/cache/save@v5.0.7") and ((.if // "") | test("^inputs\\.save-mutable == '\''true'\'' && env\\.HIT_(RUST|B2D|OBJ|HYB|VST|BR) != '\''true'\''$"))] | (length == 6) and all),
      ([$sec.runs.steps[] | select(.uses == "runs-on/cache/save@v5.0.7" and .with.path == "lift/out-app/bundle") | (.if == null) and (.with.key == "${{ inputs.bundle-key }}")] | (length == 1) and all),
      ([$saved_mut[] | select(. as $m | ($rew_all | index($m)) != null)] | length == 6),
      ([$sea, $sec, $rew] | all(.runs.steps | map(.with.key // "") | any(startswith("hyb-cache-v3-")))),
      ([$sea, $sec, $rew, $sde] | all(.runs.steps | map(.with.key // "") | any(startswith("br-cache-v2-")))),
      ([$set.runs.steps[] | .run // ""] | join("\n") | contains("HIT_RUST=")),
      ([$sea.runs.steps[] | .run // ""] | join("\n") | contains("HIT_B2D=") and contains("HIT_OBJ=") and contains("HIT_HYB=") and contains("HIT_VST=") and contains("HIT_BR=")),
      ($fn_i != null and $sv_i != null and $fn_i < $sv_i),
      (($bs[$sv_i].if // "") == "steps.bundle-hit.outputs.cache-hit != '\''true'\''"),
      (($bs[$sv_i].with["save-mutable"] // "") | contains("github.event_name == '\''merge_group'\''") and contains("github.event_name == '\''push'\'' && github.ref == '\''refs/heads/main'\''") and (contains("pull_request") | not)),
      ([$bs[] | select(.id == "keys") | (.run // "") | contains("github.event_name == '\''pull_request'\'' && '\''engine-bundle-pr-'\'' || '\''engine-bundle-'\''")] | (length == 1) and all),
      ([$bs[] | select(.id == "bundle-hit") | (.with.key == "${{ steps.keys.outputs.engine_key }}") and ((.if // "") | contains("merge_group") and contains("refs/heads/main") and (contains("pull_request") | not))] | (length == 1) and all),
      (($qr_pr_key | sub("^engine-bundle-pr-\\$\\{\\{ "; "") | sub(" \\}\\}$"; "")) == ($e2e_key | capture("(?<h>hashFiles\\([^)]+\\))").h))
    ] | all
  ' "$T/engine-build.yml.json" "$T/act-setup-engine-toolchain.json" "$T/act-setup-engine-assets.json" "$T/act-save-engine-caches.json" "$T/act-restore-engine-worker.json" "$T/act-setup-dependabot-engine.json" "$T/quarantine.yml.json" "$T/act-run-e2e.json")
  if [ "$eb_lines" -le 365 ] && [ "$qr_lines" -le 100 ] && [ "$sea_lines" -le 120 ] && [ "$sec_lines" -le 120 ] && [ "$rew_lines" -le 120 ] && [ "$legacy_hits" -eq 0 ] && [ "$jq_ok" = "true" ] &&
    grep -qF 'function pruneCacheDir(' "$top/app/scripts/pack-assets.mjs" &&
    grep -qF 'fn exe_sig_for_path(' "$top/lift/crates/ss-wasmgen/src/hybrid.rs" &&
    grep -qF 'fn prune_hyb_cache(' "$top/lift/crates/ss-wasmgen/src/hybrid.rs" &&
    grep -qF 'fn prune_obj_cache(' "$top/lift/crates/ss-build/src/main.rs" &&
    grep -qF 'hyb-cache-v3' "$top/AGENTS.md" &&
    grep -qF 'br-cache-v2' "$top/AGENTS.md" &&
    grep -qF 'Wave 30' "$top/docs/HARNESS_V2.md" &&
    grep -qF 'Wave 30' "$top/pm-work/AGENTS.md"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 32 (L-126): open-pr fail-closed pre-commit & pre-push state==open guard (<=400 lines), strict >=3 failed-attempt In progress splits, MAX_DECOMPOSE_PER_ISSUE=3 (zero re-export alias), zero report.md leak, L-126 ledger/docs sync" "$(
  ag_lines=$(wc -l < "$WF/agent-v2.yml" | tr -d ' ')
  mrjs="$top/tools/harness-v2/model-router.mjs"
  pmjs="$top/tools/harness-v2/pm-triage.mjs"
  jq_ok=$(jq -r '
    ([.jobs["open-pr"].steps[] | (.run // "") | select(contains("git push"))][0] // "") as $op_run |
    [
      ($op_run | contains("if [ \"$issue_state\" != \"open\" ]; then")),
      ($op_run | contains("live_state=$(gh api \"repos/$GH_REPO/issues/$ISSUE\" --jq '\''.state // \"\"'\'')")),
      ($op_run | contains("if [ \"$live_state\" != \"open\" ]; then")),
      ($op_run | (index("git commit") < index("if [ \"$live_state\" != \"open\" ]; then"))),
      ($op_run | (index("if [ \"$live_state\" != \"open\" ]; then") < index("git push"))),
      ($op_run | (index("if [ \"$live_state\" != \"open\" ]; then") < index("gh pr create")))
    ] | all
  ' "$AJ")
  if [ "$ag_lines" -le 400 ] && [ "$jq_ok" = "true" ] &&
    grep -qF 'export const MAX_DECOMPOSE_PER_ISSUE = 3;' "$mrjs" &&
    ! grep -qE 'extractAgentDiagnostics|extract-agent-diag|agent-diag' "$mrjs" &&
    ! grep -qF 'export { MAX_DECOMPOSE_PER_ISSUE' "$pmjs" &&
    grep -qF 'export const MIN_STALLED_IN_PROGRESS_FAILED_ATTEMPTS = 3;' "$pmjs" &&
    grep -qF 'export function canSplitInProgressTarget(' "$pmjs" &&
    grep -qF 'L-126' "$top/pm-work/ledger/instructions.tsv" &&
    grep -qF 'L-126' "$top/pm-work/plan.md" &&
    grep -qF 'L-126' "$top/AGENTS.md" &&
    grep -qF 'L-126' "$top/pm-work/AGENTS.md" &&
    ! grep -qF 'MAX_DECOMPOSE_PER_ISSUE=1' "$top/docs/HARNESS_V2.md" &&
    grep -qF 'Wave 32' "$top/docs/HARNESS_V2.md"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 32b (hotfix): GraphQL-only collectOpenIssues (comments(last: 50), zero REST pagination, honest recent_failed_window + decomposedPrereqsTruncated) & zero-silent-drop per-issue decompose concurrency" "$(
  pm_lines=$(wc -l < "$WF/pm-triage.yml" | tr -d ' ')
  pmjs="$top/tools/harness-v2/pm-triage.mjs"
  collect_fn=$(node -e '
    const fs = require("node:fs");
    const src = fs.readFileSync(process.argv[1], "utf8");
    const m = /export function collectOpenIssues\([\s\S]*?\n\}/.exec(src);
    console.log(m ? m[0] : "");
  ' "$pmjs")
  pm_conc_ok=$(jq -r '[((.concurrency.group // "") | contains("pm-triage-decompose-") and contains("pm-triage-singleton") and contains("pm-triage-noop-")), (.concurrency["cancel-in-progress"] == false)] | all' "$PMJ")
  if [ "$pm_lines" -le 160 ] && [ "$pm_conc_ok" = "true" ] &&
    grep -qF 'comments(last: 50)' "$pmjs" &&
    grep -qF 'recent_failed_window=' "$pmjs" &&
    grep -qF 'decomposedPrereqsTruncated' "$pmjs" &&
    [ -n "$collect_fn" ] &&
    ! grep -qE 'fetchIssueComments|ghApiPaginate' <<<"$collect_fn" &&
    grep -qF 'recentFailedWindowCount' "$top/docs/HARNESS_V2.md" &&
    grep -qF 'recentFailedWindowCount' "$top/pm-work/AGENTS.md"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 33 (L-127): Stage 1 Section-0 full extraction (--all + RESIDUALS.tsv), full-row inventory hashing (--from-dir), ci/resources-prefixes.txt retirement, rewired action cache keys, and L-127 governance sync" "$(
  plan_chars=$(wc -m < "$top/pm-work/plan.md" | tr -d ' ')
  l127_nf=$(awk -F'\t' '$1 == "L-127" && $2 == "2026-12-13" { print NF }' "$top/pm-work/ledger/instructions.tsv")
  if bash -n "$top/tools/harness-v2/extract-resources.sh" &&
    bash -n "$top/tools/harness-v2/verify-engine-bundle.sh" &&
    [ "$plan_chars" -le 40000 ] &&
    [ "$l127_nf" = "5" ] &&
    [ ! -e "$top/ci/resources-prefixes.txt" ] &&
    ! grep -qF 'ci/resources-prefixes.txt' \
      "$top/.github/actions/setup-engine-assets/action.yml" \
      "$top/.github/actions/restore-engine-worker/action.yml" \
      "$top/.github/actions/setup-dependabot-engine/action.yml" \
      "$top/.github/actions/run-e2e/action.yml" \
      "$top/.github/actions/run-perf-gate/action.yml" &&
    grep -qF 'tools/installer-files.mjs' "$top/.github/actions/setup-engine-assets/action.yml" &&
    grep -qF 'tools/installer-files.mjs' "$top/.github/actions/restore-engine-worker/action.yml" &&
    grep -qF 'tools/installer-files.mjs' "$top/.github/actions/setup-dependabot-engine/action.yml" &&
    grep -qF 'tools/harness-v2/extract-resources.sh' "$top/.github/actions/setup-engine-assets/action.yml" &&
    grep -qF 'tools/harness-v2/extract-resources.sh' "$top/.github/actions/restore-engine-worker/action.yml" &&
    grep -qF 'tools/harness-v2/extract-resources.sh' "$top/.github/actions/setup-dependabot-engine/action.yml" &&
    grep -qF 'node tools/installer-extract.mjs "$RUNNER_TEMP/i.exe" lift/out-app/host-extra/resources --all' "$top/tools/harness-v2/extract-resources.sh" &&
    ! grep -qF 'ci/resources-prefixes.txt' "$top/tools/harness-v2/extract-resources.sh" &&
    grep -qF 'RESIDUALS.tsv' "$top/tools/installer-extract.mjs" &&
    grep -qF 'L-127' "$top/AGENTS.md" &&
    grep -qF 'L-127' "$top/pm-work/AGENTS.md" &&
    grep -qF 'L-127' "$top/pm-work/plan.md" &&
    grep -qF 'L-127' "$top/docs/HARNESS_V2.md"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 34 (L-128): End-to-End Dependabot auto-merge B1-B6 (3-way merge-tree, Cargo merge_group isolation <=365 lines, 13 non-skipped statuses + externalRunsCache, 1-at-a-time sweep MQ drain, oc-bridge allowlist/unstarted handleScheduled sweep/neutral/non-halting source=dequeued, L-128 docs)" "$(
  eb_lines=$(wc -l < "$WF/engine-build.yml" | tr -d ' ')
  sde_lines=$(wc -l < "$ACT/setup-dependabot-engine/action.yml" | tr -d ' ')
  vde_lines=$(wc -l < "$ACT/verify-dependabot-engine/action.yml" | tr -d ' ')
  dep_t0="$top/tools/harness-v2/run-dependabot-tier0.sh"
  dep_pre="$top/tools/harness-v2/run-dependabot-engine-pre.sh"
  vmg="$top/tools/harness-v2/verify-merge-group.mjs"
  amg="$top/tools/harness-v2/auto-merge-gate.mjs"
  dpjs="$top/tools/harness-v2/dependabot-pr.mjs"
  rop="$top/tools/harness-v2/restack-open-prs.mjs"
  pbts="$top/pm-work/project-bridge/src/index.ts"
  jq_ok=$(jq -s -r '
    .[0] as $eb | .[1] as $sde | .[2] as $vde |
    [
      ($eb.jobs.scope.outputs.has_dependabot == "${{ steps.verify-mg.outputs.has_dependabot }}"),
      (($eb.jobs["build-engine"].if // "") | contains("needs.scope.outputs.has_dependabot != '\''true'\''")),
      ([$eb.jobs["build-engine"].steps[] | select((.with.name // "") | startswith("func-names-")) | .with["retention-days"] == 90] | (length == 1) and all),
      ([$eb.jobs["deploy-preview"].steps[] | select(.uses == "$/.github/actions/setup-r2")] | length == 0),
      (($eb.jobs["build-dependabot-engine"].needs // []) | index("resolve-dependabot") != null and index("scope") != null),
      (($eb.jobs["build-dependabot-engine"].if // "") | contains("merge_group") and contains("needs.scope.outputs.has_dependabot == '\''true'\''")),
      (($eb.jobs["bundle-dependabot-engine"].if // "") | contains("merge_group")),
      ([$eb.jobs["bundle-dependabot-engine"].steps[] | select(.uses == "$/.github/actions/setup-dependabot-engine") | ((.with["r2-art-key-id"] // "") | contains("github.event_name != '\''merge_group'\''")) and ((.with["r2-art-secret-key"] // "") | contains("github.event_name != '\''merge_group'\''"))] | (length == 1) and all),
      (($eb.jobs["verify-dependabot-engine"].if // "") | contains("merge_group")),
      (($eb.jobs["e2e-tier1"].if // "") | contains("merge_group") and contains("needs.verify-dependabot-engine.result == '\''success'\''")),
      (($eb.jobs["perf-gate"].if // "") | contains("merge_group") and contains("needs.verify-dependabot-engine.result == '\''success'\''")),
      ([$eb.jobs["e2e-tier1"].steps[0].with.ref, $eb.jobs["perf-gate"].steps[0].with.ref] | all(contains("needs.verify-dependabot-engine.result == '\''success'\''") and contains("'\''main'\''"))),
      (($eb.jobs["merge-gate"].needs // []) | index("verify-dependabot-engine") != null),
      (($eb.jobs["merge-gate"].steps[0].env.STATE // "") | contains("needs.scope.outputs.has_dependabot == '\''true'\''") and contains("needs.verify-dependabot-engine.result")),
      ($sde.inputs["r2-art-key-id"].required == false and $sde.inputs["r2-art-secret-key"].required == false),
      ([$sde.runs.steps[] | select(((.env // {}) | has("AWS_ACCESS_KEY_ID")) and (.run != null)) | (.run | contains("AWS_ACCESS_KEY_ID:-") and contains("AWS_SECRET_ACCESS_KEY:-") and contains("ci/artifacts.lock") and contains("sha256sum") and contains("exit 1"))] | (length == 1) and all),
      ([$sde.runs.steps[] | select(.id != "lock-keys" and ((.run // "") | test("run-engine-assets\\.sh\"? --extract-only"))) | (((.env // {}) | length == 0) and (.run | contains("FL_INSTALLER_FILE=") and contains("VERIFIED_EXT_DIR=") and contains("LOCK_FILE=")))] | (length == 1) and all),
      ($vde.inputs["bundle-key"] == null)
    ] | all
  ' "$T/engine-build.yml.json" "$T/act-setup-dependabot-engine.json" "$T/act-verify-dependabot-engine.json")
  dep_pre_gitc=$(grep -vE '^[[:space:]]*#' "$dep_pre" | grep -cE '\bgit[[:space:]]+-c\b' || true)
  if [ "$eb_lines" -le 365 ] && [ "$sde_lines" -le 120 ] && [ "$vde_lines" -le 120 ] && [ "$jq_ok" = "true" ] &&
    [ "$dep_pre_gitc" -eq 0 ] &&
    grep -qF 'git merge-tree --write-tree "origin/$base_ref" FETCH_HEAD' "$dep_t0" &&
    grep -qF 'git rev-parse --is-shallow-repository' "$dep_pre" &&
    grep -qF 'git fetch --no-tags --unshallow origin "+refs/heads/$dep_base:refs/remotes/origin/$dep_base" "+refs/pull/$dep_pr/head:refs/remotes/origin/pr-$dep_pr"' "$dep_pre" &&
    grep -qF 'git merge-tree --write-tree "origin/$dep_base" "refs/remotes/origin/pr-$dep_pr"' "$dep_pre" &&
    ! grep -qF 'engine/Cargo files and is rejected on merge_group' "$vmg" &&
    grep -qF 'export const DEPENDABOT_EXTERNAL_RUN_QUERY_STATUSES =' "$amg" &&
    grep -qF "'neutral'" "$amg" &&
    grep -qF 'externalRunsCache' "$amg" &&
    grep -qF 'export function fetchDependabotExternalCheckRuns(' "$amg" &&
    grep -qF '(recheck) ([0-9a-f]{40})(?: source=dequeued)?' "$dpjs" &&
    grep -qF 'author { __typename login }' "$rop" &&
    grep -qF 'mergeQueue(branch: "main")' "$rop" &&
    grep -qF 'externalRunsCache' "$rop" &&
    grep -qF 'mq-busy-skipped' "$rop" &&
    grep -qF 'export const isDependabotAllowedPullFiles =' "$pbts" &&
    grep -qF 'DEPENDABOT_ALLOWED_FILE_RE' "$pbts" &&
    grep -qF '"dependabot-pr-dequeued"' "$pbts" &&
    ! grep -qF 'mq-recheck-limit' "$pbts" &&
    grep -qF 'dependabotPrs: collectOpenDependabotPrs(prsResp.nodes)' "$pbts" &&
    grep -qF 'dependabotTriggered' "$pbts" &&
    grep -qF 'dependabotReservedSubrequests' "$pbts" &&
    grep -qF '"neutral"' "$pbts" &&
    grep -qE $'^L-128\t2026-12-13\t' "$top/pm-work/ledger/instructions.tsv" &&
    grep -qF 'L-128' "$top/AGENTS.md" &&
    grep -qF 'L-128' "$top/pm-work/AGENTS.md" &&
    grep -qF 'Wave 34' "$top/docs/HARNESS_V2.md"; then
    echo true
  else
    echo false
  fi
)" true

ok "L-129 Phase 1: ClientErrorBridge RPC-only WorkerEntrypoint, Search dedup/Rule 8 guard, pm-triage.yml batch drain + continuation + pm-apply-singleton (<=160 lines), 3-way verdict + strict not_planned/slow-disk policy, single-plugin Japanese title entity-dedup, and L-129 docs" "$(
  pm_lines=$(wc -l < "$WF/pm-triage.yml" | tr -d ' ')
  pbts="$top/pm-work/project-bridge/src/index.ts"
  seljs="$top/tools/select-targets.mjs"
  jq_ok=$(jq -r '
    ([.jobs["pm-plan"].steps[] | .run // ""] | join("\n")) as $runs |
    ([.jobs["pm-plan"].steps[] | select(.id == "precheck") | .run // ""][0] // "") as $pre_run |
    ([.jobs["pm-plan"].steps[] | select(.id == "validate") | .run // ""][0] // "") as $val_run |
    [
      ((.on | keys | sort) == ["issue_comment","issues","pull_request"]),
      ((.on.issues.types | sort) == ["closed","opened"]),
      ((.concurrency.group // "") | contains("pm-triage-client-error") and contains("<!-- harness-v2:client-error-triage -->") and contains("<!-- harness-v2:client-error-drain")),
      ((.concurrency.group // "") | [scan("github\\.event_name == '\''issues'\''[^)|]*")] | (length == 2) and all(contains("github.event.action == "))),
      (.concurrency["cancel-in-progress"] == false),
      (.jobs["pm-apply"].concurrency.group == "pm-apply-singleton"),
      (.jobs["pm-apply"].concurrency["cancel-in-progress"] == false),
      ((.jobs["pm-plan"].if // "") | contains("github.event.action == '\''opened'\''") and contains("oc-bridge-for-signature-studio[bot]") and contains("<!-- harness-v2:client-error-triage -->") and contains("<!-- harness-v2:client-error-drain") and contains("github.event.issue.type.name != '\''Task'\''")),
      ((.jobs["pm-plan"].if // "") | [scan("github\\.event_name == '\''issues'\''[^)|]*")] | (length == 2) and all(contains("github.event.action == "))),
      ([.jobs["pm-plan"].steps[] | select(.id == "precheck") | (.env.ISSUE_AUTHOR == "${{ github.event.issue.user.login }}")] | (length == 1) and all),
      ($pre_run | contains("no_untriaged=") and contains("(.targetIssues // []) | length == 0")),
      ([.jobs["pm-plan"].steps[] | select(.id == "validate") | (.env.NO_UNTRIAGED == "${{ steps.precheck.outputs.no_untriaged }}") and ((.env.CE_MODE // "") | contains("github.event_name == '\''issues'\''") and contains("<!-- harness-v2:client-error-drain"))] | (length == 1) and all),
      ($val_run | contains("NO_UNTRIAGED") and contains("pm-plan precheck failed before budget check")),
      ($runs | contains("collect-client-errors \"$GH_REPO\" \"$ISSUE_NUM\" > \"$RUNNER_TEMP/client-error.json\"") and contains("<!-- harness-v2:client-error-drain") and (contains("client-error issue #$ISSUE_NUM opened: $ISSUE_TITLE") | not) and contains("elif [ \"$EVENT_NAME\" = \"issues\" ]; then [ \"$ISSUE_AUTHOR\" = \"oc-bridge-for-signature-studio[bot]\" ] && trigger=\"client-error issue #$ISSUE_NUM $EVENT_ACTION\" || trigger=\"issue #$ISSUE_NUM closed: $ISSUE_TITLE\"") and contains("--slurpfile clientErrorTargets \"$RUNNER_TEMP/client-error.json\"") and contains("clientErrorMode: $clientErrorMode") and contains("client_error_redrive=") and contains(".clientErrorVerdicts//[]") and contains(".clientErrorHandoffs//[]")),
      (.jobs["pm-plan"].outputs.client_error_redrive == "${{ steps.validate.outputs.client_error_redrive }}"),
      (.jobs["pm-plan"].outputs.no_untriaged == "${{ steps.precheck.outputs.no_untriaged }}"),
      (.jobs["pm-plan"].outputs.upload_ok == "${{ steps.upload.outcome == '\''success'\'' }}"),
      ((.jobs["pm-apply"].if // "") | contains("needs.pm-plan.outputs.client_error_redrive == '\''true'\''") and contains("needs.pm-plan.result != '\''success'\''") and contains("needs.pm-plan.outputs.no_untriaged != '\''true'\''") and contains("github.event.action == '\''opened'\''") and contains("<!-- harness-v2:client-error-drain")),
      ([.jobs["pm-apply"].steps[] | select((.uses // "") | startswith("actions/download-artifact@")) | (.if == "needs.pm-plan.outputs.upload_ok == '\''true'\''")] | (length == 1) and all),
      ([.jobs["pm-apply"].steps[] | select((.run // "") | contains("pm-triage.mjs apply")) | (.env.TRIGGER_ACTION == "${{ github.event.action }}") and (.env.PM_PLAN_RESULT == "${{ needs.pm-plan.result }}") and ((.env.CLIENT_ERROR_MODE // "") | contains("github.event_name == '\''issues'\''") and contains("<!-- harness-v2:client-error-drain")) and (.env.CLIENT_ERROR_REDRIVE == "${{ needs.pm-plan.outputs.client_error_redrive }}") and ((.run // "") | contains("run_redrive") and contains("for _i in 1 2 3") and contains("redrive-client-errors") and contains("--rearm") and contains("pm-plan failed before artifact upload") and contains("pm-apply validate/scan/apply failed") and contains("CLIENT_ERROR_MODE") and contains("exit \"$rc\"") and (contains("|| true") | not))] | (length == 1) and all)
    ] | all
  ' "$PMJ")
  if [ "$pm_lines" -le 160 ] && [ "$jq_ok" = "true" ] &&
    grep -qF 'export class ClientErrorBridge extends WorkerEntrypoint<Bindings>' "$pbts" &&
    grep -qF 'async reportClientError(' "$pbts" &&
    ! grep -qE 'app\.(post|get|all)\(["'\'']/.*client-error' "$pbts" &&
    ! grep -qF 'user.login === BRIDGE_BOT_LOGIN' "$seljs" &&
    grep -qE $'^L-129\t2026-12-13\t' "$top/pm-work/ledger/instructions.tsv" &&
    grep -qF 'L-129' "$top/AGENTS.md" &&
    grep -qF 'L-129' "$top/pm-work/AGENTS.md" &&
    grep -qF 'L-129' "$top/pm-work/README.md" &&
    grep -qF 'L-129' "$top/docs/HARNESS_V2.md"; then
    echo true
  else
    echo false
  fi
)" true

ok "Wave 35a (#510, #536, C-01..C-05, C-07..C-09, C-11..C-14, C-18, C-19): stacked MQ scope, bundle telemetry+SHA256SUMS, R2/GITHUB_OUTPUT/NODE_OPTIONS isolation, C-03 locked gating, C-04 cache keys, C-07 deploy head check, C-08 per-issue artifacts, C-18 ci cleanup, C-19 lock verify" "$(
  eb_lines=$(wc -l < "$WF/engine-build.yml" | tr -d ' ')
  ac_lines=$(wc -l < "$WF/app-ci.yml" | tr -d ' ')
  ag_lines=$(wc -l < "$WF/agent-v2.yml" | tr -d ' ')
  qr_lines=$(wc -l < "$WF/quarantine.yml" | tr -d ' ')
  emsdk_pin=$(sed -n 's/^EMSDK_VERSION=//p' "$top/ci/versions.env" | tr -d '[:space:]')
  node_pin=$(sed -n 's/^NODE_VERSION=//p' "$top/ci/versions.env" | tr -d '[:space:]')
  jq_ok=$(jq -s -r --arg emsdk "$emsdk_pin" --arg node "$node_pin" '
    .[0] as $eb | .[1] as $ac | .[2] as $ag | .[3] as $dw |
    .[4] as $sea | .[5] as $see | .[6] as $set | .[7] as $re2e | .[8] as $rpg | .[12] as $sr2 | .[13] as $sde | .[14] as $sec | .[15] as $rew |
    [
      # C-01 / L-133b: ZERO PR code before ANY R2_ARTIFACT_* step across build-engine, setup-r2, setup-external-extra (L-133b data-only HEAD read gated by detached origin/main external-extra-mode.mjs + extract-external-extra.sh), setup-engine-assets, run-e2e, run-perf-gate; explicit trusted paths on --keys; ZERO L-103/L-108 pre-merge compat shim; app-dist-engine retention-days=7 preserved
      ([$eb.jobs["build-engine"].steps[] | select((.with.name // "") | startswith("app-dist-engine-")) | .with["retention-days"] == 7] | (length == 1) and all),
      ($eb.jobs["build-engine"].steps | (map(.uses == "$/.github/actions/setup-external-extra") | index(true)) as $ext_i | (map(.uses == "$/.github/actions/setup-engine-assets") | index(true)) as $sea_i | (map(.uses == "$/.github/actions/setup-engine-toolchain") | index(true)) as $set_i | ($ext_i != null and $sea_i != null and $set_i != null and $ext_i < $set_i and $sea_i < $set_i)),
      ([$sr2.runs.steps[] | select((.run // "") | contains("read-endpoint.mjs") and contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach") and contains("origin/main"))] | length == 1),
      ([$sea.runs.steps[] | select(.id == "lock-keys" and ((.run // "") | contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach") and contains("origin/main") and contains("run-engine-assets.sh\" --keys \"$tm/ci/artifacts.lock\" \"$tm/ci/external-installers.txt\" ci/plugin-builtin-prefixes.txt lift/plugins")))] | length == 1),
      ([$sea.runs.steps[] | select(((.env // {}) | has("AWS_ACCESS_KEY_ID")) and (.run != null)) | ((.run | contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach") and contains("origin/main") and contains("ci/artifacts.lock") and contains("sha256sum") and contains("cp -f")) and ((.run | test("ss-build|extract-resources\\.sh|run-engine-assets\\.sh|\\bln\\b")) | not))] | length == 1),
      ([$sea.runs.steps[] | select(.id != "lock-keys" and ((.run // "") | test("ss-build|extract-resources\\.sh|run-engine-assets\\.sh|place-plugin-dlls\\.mjs")))] | length == 0),
      ($set.runs.steps | (map(.id == "trusted") | index(true)) as $tr_i | (map((.run // "") | contains("run-engine-pre.sh")) | index(true)) as $pre_i | ($tr_i != null and $pre_i != null and $tr_i < $pre_i and (($set.runs.steps[$tr_i].run // "") | contains("tools/place-plugin-dlls.mjs") and contains("place_sha=")))),
      ([$set.runs.steps[] | select((.run // "") | contains("bash tools/harness-v2/run-engine-assets.sh --extract-only")) | (((.env // {}) | length == 0) and (.run | contains("steps.trusted.outputs.sha") and contains("steps.trusted.outputs.lock_sha") and contains("steps.trusted.outputs.ext_sha") and contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach \"$tm\" \"$ref\"") and contains("LOCK_FILE=\"$tm/ci/artifacts.lock\"") and contains("EXT_LIST=\"$tm/ci/external-installers.txt\"") and contains("FL_INSTALLER_FILE=") and contains("VERIFIED_EXT_DIR=") and (contains("grep") | not) and (contains("local-aws-shim") | not)))] | length == 1),
      ([$set.runs.steps[] | select(.name == "Place builtin plugin DLLs & data from host-extra/plugins") | (((.env // {}) | length == 0) and (.run | contains("steps.trusted.outputs.sha") and contains("steps.trusted.outputs.place_sha") and contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach \"$tm\" \"$ref\"") and contains("sha256sum \"$tm/tools/place-plugin-dlls.mjs\"") and contains("node \"$tm/tools/place-plugin-dlls.mjs\" --root \"$PWD\" --strict")))] | length == 1),
      ([$sde.runs.steps[] | select(((.env // {}) | has("AWS_ACCESS_KEY_ID")) and (.run != null)) | (.run | contains("steps.lock-keys.outputs.sha") and contains("steps.lock-keys.outputs.lock_sha") and contains("steps.lock-keys.outputs.ext_sha") and contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach \"$tm\" \"$ref\"") and contains("\"$tm/ci/artifacts.lock\"") and contains("\"$tm/ci/external-installers.txt\"") and contains("sha256sum") and contains("cp -f") and (test("\\bln\\b") | not))] | length == 1),
      ([$sde.runs.steps[] | select(.id != "lock-keys" and ((.run // "") | contains("bash \"$tm/tools/harness-v2/run-engine-assets.sh\" --extract-only"))) | (((.env // {}) | length == 0) and (.run | contains("steps.lock-keys.outputs.sha") and contains("steps.lock-keys.outputs.assets_sha") and contains("steps.lock-keys.outputs.res_sha") and contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach \"$tm\" \"$ref\"") and contains("LOCK_FILE=\"$tm/ci/artifacts.lock\"") and contains("EXT_LIST=\"$tm/ci/external-installers.txt\"")))] | length == 1),
      ([$sde.runs.steps[] | select(.name == "Place builtin plugin DLLs & data from host-extra/plugins") | (((.env // {}) | length == 0) and (.run | contains("steps.lock-keys.outputs.sha") and contains("steps.lock-keys.outputs.place_sha") and contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach \"$tm\" \"$ref\"") and contains("sha256sum \"$tm/tools/place-plugin-dlls.mjs\"") and contains("node \"$tm/tools/place-plugin-dlls.mjs\" --root \"$PWD\" --strict")))] | length == 1),
      (($set.inputs | keys | any(test("r2-art"))) | not),
      ([$see.runs.steps[] | select(.id == "extra-keys" and ((.run // "") | contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach \"$tm\" \"$ref\"") and contains("origin/main") and contains("env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY node \"$tm/tools/harness-v2/external-extra-mode.mjs\"") and contains("bash \"$tm/tools/harness-v2/extract-external-extra.sh\" --keys \"$data_dir/ci/external-extra.tsv\" \"$data_dir/ci/artifacts.lock\" \"$tm/tools/harness-v2/extract-external-extra.sh\"")))] | length == 1),
      ([$see.runs.steps[] | select((.run // "") | contains("bash \"$tm/tools/harness-v2/extract-external-extra.sh\"") and contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach \"$tm\" \"$ref\"") and contains("origin/main") and contains("env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY node \"$tm/tools/harness-v2/external-extra-mode.mjs\"") and (contains("node tools/harness-v2/") | not) and (contains("bash tools/harness-v2/") | not))] | length == 2),
      ([$re2e.runs.steps[] | select(.id == "lock-keys" and ((.run // "") | contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach") and contains("origin/main") and contains("run-engine-assets.sh\" --keys \"$tm/ci/artifacts.lock\" \"$tm/ci/external-installers.txt\" ci/plugin-builtin-prefixes.txt lift/plugins")))] | length == 1),
      ([$rpg.runs.steps[] | select(.id == "lock-keys" and ((.run // "") | contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach") and contains("origin/main") and contains("run-engine-assets.sh\" --keys \"$tm/ci/artifacts.lock\" \"$tm/ci/external-installers.txt\" ci/plugin-builtin-prefixes.txt lift/plugins")))] | length == 1),
      ([$sec.runs.steps[] | select(.id == "lock-keys" and ((.run // "") | contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach") and contains("origin/main") and contains("run-engine-assets.sh\" --keys \"$tm/ci/artifacts.lock\" \"$tm/ci/external-installers.txt\" ci/plugin-builtin-prefixes.txt lift/plugins")))] | length == 1),
      ([$rew.runs.steps[] | select(.id == "lock-keys" and ((.run // "") | contains("run-engine-assets.sh --keys ci/artifacts.lock ci/external-installers.txt ci/plugin-builtin-prefixes.txt lift/plugins")))] | length == 1),
      ([$sde.runs.steps[] | select(.id == "lock-keys" and ((.run // "") | contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach") and contains("origin/main") and contains("run-engine-assets.sh\" --keys \"$tm/ci/artifacts.lock\" \"$tm/ci/external-installers.txt\" ci/plugin-builtin-prefixes.txt lift/plugins") and contains("assets_sha=") and contains("res_sha=") and contains("place_sha=")))] | length == 1),
      ([$sea, $sde, $rew] | all([.runs.steps[] | select((.with.path? // "") | IN("lift/out-app/host","lift/out-app/host-extra/resources","lift/out-app/host-extra/plugins","lift/out-app/external")) | (.with.key | contains("tools/harness-v2/run-engine-assets.sh"))] | (length == 4) and all)),
      ([$sea, $sde, $rew] | all([.runs.steps[] | select((.with.path? // "") | IN("lift/out-app/host-extra/resources","lift/out-app/host-extra/plugins")) | (.with.key | contains("tools/harness-v2/extract-resources.sh"))] | (length == 2) and all)),
      ([$sea, $sde, $re2e, $rpg] | all([.runs.steps[] | select(.with.path? == "lift/out-app/host-extra/resources/Data/Demo projects") | (.with.key | contains("tools/harness-v2/run-engine-assets.sh") and contains("tools/harness-v2/extract-resources.sh"))] | (length == 1) and all)),
      # C-03: run-e2e and run-perf-gate execute from detached origin/main worktrees on BOTH pull_request and merge_group (keeping origin/main lift/plugins intact), with fail-closed trusted-operator HEAD exception in run-e2e using strictly origin/main $tm trust primitives (zero workspace-HEAD .mjs execution)
      ([$re2e.runs.steps[] | select(.id == "e2e-mode" and ((.if // "") | contains("pull_request") and contains("merge_group")) and ((.env.GH_TOKEN // "") | contains("github.token")) and ((.run // "") | contains("+refs/heads/main:refs/remotes/origin/main") and contains("use_head=false") and contains("git diff --quiet origin/main HEAD -- tools/e2e/") and contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach \"$tm\" origin/main") and contains("TRUSTED_MAIN=\"$tm\"") and contains("tools/harness-v2/constants.mjs") and contains("TRUSTED_OPERATOR_LOGINS") and contains("tools/harness-v2/verify-merge-group.mjs") and contains("collectQueuePrNumbersUpToHead") and contains("agent/issue-") and contains("dependabot/") and contains("changed_files") and (contains("node tools/harness-v2/") | not)))] | length == 1),
      ([$re2e.runs.steps[] | select((.run // "") | contains("pull_request") and contains("merge_group") and contains("steps.e2e-mode.outputs.use_head") and contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach \"$tm\" origin/main") and contains("node \"$tm/tools/e2e/run.mjs\"") and contains("$tm/tools/e2e/judge.jq") and contains("origin/main:tools/e2e/judge.jq") and contains("-u GH_TOKEN -u GITHUB_TOKEN") and (contains("git diff --quiet origin/main HEAD -- tools/e2e/judge.jq") | not) and (contains("&& judge_jq=") | not) and (contains("lift/plugins") | not)) | ((.env // {}) | has("GH_TOKEN") | not)] | length == 1),
      ([$rpg.runs.steps[] | select(((.if // "") | contains("pull_request") and contains("merge_group")) and ((.run // "") | contains("+refs/heads/main:refs/remotes/origin/main")))] | length == 1),
      ([$rpg.runs.steps[] | select((.run // "") | contains("pull_request") and contains("merge_group") and contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach \"$tm\" origin/main") and contains("node \"$tm/tools/perf-gate/run.mjs\""))] | length == 1),
      # Zero unhardened plain `git worktree add --detach` across all composite actions
      ([.[].runs?.steps[]? | select((.run // "") | contains("git worktree add --detach"))] | length == 0),
      # Timeouts and deploy job names preserved across app-ci.yml and engine-build.yml
      ($ac.jobs["merge-gate"]["timeout-minutes"] == 5 and $ac.jobs["deploy-preview"]["timeout-minutes"] == 15 and $ac.jobs.deploy["timeout-minutes"] == 15 and (($ac.jobs.deploy.name // "") != "")),
      ($eb.jobs["resolve-dependabot"]["timeout-minutes"] == 5 and $eb.jobs.scope["timeout-minutes"] == 5 and $eb.jobs["merge-gate"]["timeout-minutes"] == 5 and $eb.jobs["restack-children"]["timeout-minutes"] == 5 and (($eb.jobs.deploy.name // "") != "")),
      # C-04 + R2 Phase 3: wasm-tc key hashes versions.env + extract-wasm-tc.sh only (no action.yml PR churn); zero loose restore-keys: demo- in run-e2e/run-perf-gate
      ([$set, $sde, $rew] | all([.runs.steps[] | select((.with.key // "") | startswith("wasm-tc-llvm-v3-") and contains("ci/versions.env") and contains("tools/harness-v2/extract-wasm-tc.sh") and (contains("setup-engine-toolchain/action.yml") | not))] | length == 1)),
      ([$re2e.runs.steps[], $rpg.runs.steps[]] | map(select((.with["restore-keys"] // "") | contains("demo-"))) | length == 0),
      # C-05: agent-v2 scrubs GITHUB_* around npm ci and scrubs untrusted NODE_OPTIONS while preserving explicit 12GB heap on judge
      ([$ag.jobs.worker.steps[] | select((.run // "") | contains("npm ci --prefix app") and contains("-u GITHUB_OUTPUT") and contains("-u GITHUB_ENV"))] | length == 1),
      ([$ag.jobs.worker.steps[] | select(.id == "judge") | (.run | contains("-u NODE_OPTIONS NODE_OPTIONS=\"--max-old-space-size=12288\""))] | length == 1),
      # C-07 + GHS-06 / L-134: deploy-worker verifies deploy head on main with job-scoped deploy.permissions (contents: read, actions: read) and zero top-level actions: read
      ([$dw.runs.steps[] | select(((.run // "") | contains("tools/harness-v2/verify-deploy-head.sh")) and ((.if // "") | contains("inputs.preview-name == '\'''\''")) and ((.env.GH_TOKEN // "") | contains("github.token")))] | length == 1),
      ($ac.permissions.contents == "read" and $eb.permissions.contents == "read" and $ac.permissions.actions == null and $eb.permissions.actions == null),
      ($ac.jobs.deploy.permissions.contents == "read" and $ac.jobs.deploy.permissions.actions == "read" and $eb.jobs.deploy.permissions.contents == "read" and $eb.jobs.deploy.permissions.actions == "read"),
      (($ac.jobs["deploy-preview"].permissions // {}).actions == null and ($eb.jobs["deploy-preview"].permissions // {}).actions == null),
      # C-08: agent-v2 open-pr & diff-review run per-issue via artifacts with fail-closed artifact download in diff-review and non-skipped default open-pr.json
      (($ag.jobs["open-pr"].if // "") | contains("needs.worker.result == '\''failure'\''")),
      (($ag.jobs["diff-review"].if // "") | contains("needs.open-pr.result == '\''failure'\''")),
      ([$ag.jobs["open-pr"].steps[] | select(.id == "meta") | ((.run // "") | split("\n") | (.[0] | contains("{\"issue\":%s,\"ok\":false}\\n") and (contains("skipped") | not)) and (.[1] | contains("(.exportOk == true)") and contains("{\"issue\":%s,\"ok\":false,\"skipped\":true}\\n")))] | length == 1),
      ([$ag.jobs["open-pr"].steps[] | select((.uses // "") | startswith("actions/upload-artifact@")) | select(.with.name == "agent-v2-pr-${{ matrix.issue }}")] | length == 1),
      ([$ag.jobs["diff-review"].steps[] | select((.uses // "") | startswith("actions/download-artifact@")) | select(.with.name == "agent-v2-pr-${{ matrix.issue }}" and (.["continue-on-error"] // false) == false)] | length == 1),
      ([$ag.jobs["diff-review"].steps[] | select((.uses // "") | startswith("actions/upload-artifact@")) | select(.with.name == "agent-v2-review-${{ matrix.issue }}")] | length == 1),
      # C-13: agent-v2 open-pr strips real GitHub skip directives only (not bare no ci)
      ([$ag.jobs["open-pr"].steps[] | select((.run // "") | contains("skip-checks") and contains("no[ _]ci"))] | length == 1),
      # C-18: ci/versions.env pins match every setup-emsdk and setup-node across workflows & actions
      ($emsdk != "" and $node != ""),
      ([.[].jobs[]?.steps[]?, .[].runs?.steps[]? | select((.uses // "") | startswith("emscripten-core/setup-emsdk@")) | (.with.version | tostring) == $emsdk] | (length >= 2) and all),
      ([.[].jobs[]?.steps[]?, .[].runs?.steps[]? | select((.uses // "") | startswith("actions/setup-node@")) | (.with["node-version"] | tostring) == $node] | (length >= 8) and all)
    ] | all
  ' "$T/engine-build.yml.json" "$T/app-ci.yml.json" "$T/agent-v2.yml.json" "$T/act-deploy-worker.json" \
    "$T/act-setup-engine-assets.json" "$T/act-setup-external-extra.json" "$T/act-setup-engine-toolchain.json" \
    "$T/act-run-e2e.json" "$T/act-run-perf-gate.json" "$T"/pr-review.yml.json "$T"/pm-triage.yml.json "$T"/quarantine.yml.json "$T"/act-setup-r2.json "$T"/act-setup-dependabot-engine.json "$T"/act-save-engine-caches.json "$T"/act-restore-engine-worker.json)
  if [ "$eb_lines" -le 365 ] && [ "$ac_lines" -le 185 ] && [ "$ag_lines" -le 400 ] && [ "$qr_lines" -le 100 ] &&
    [ "$jq_ok" = "true" ] &&
    [ ! -e "$top/ci/lib/common.sh" ] && [ ! -e "$top/ci/external-inputs.sha256" ] &&
    [ -x "$top/tools/harness-v2/verify-deploy-head.sh" ] &&
    grep -qF 'ENG_BASE' "$top/tools/harness-v2/detect-engine-scope.sh" &&
    grep -qF 'ENG_BASE' "$top/tools/harness-v2/run-tier0.sh" &&
    grep -qF 'tools/place-plugin-dlls.mjs' "$top/tools/harness-v2/detect-engine-scope.sh" &&
    grep -qF 'tools/place-plugin-dlls.mjs' "$top/tools/harness-v2/run-tier0.sh" &&
    grep -qF 'place-plugin-dlls' "$top/tools/harness-v2/verify-deploy-head.sh" &&
    grep -qF 'env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY' "$top/tools/harness-v2/run-tier0.sh" &&
    grep -qF 'SHA256SUMS' "$top/tools/harness-v2/verify-engine-bundle.sh" &&
    grep -qF 'boot telemetry:' "$top/tools/harness-v2/verify-engine-bundle.sh" &&
    grep -qF 'artifacts.lock' "$top/tools/harness-v2/extract-resources.sh" &&
    grep -qF 'verify_locked_file' "$top/tools/harness-v2/run-engine-assets.sh" &&
    grep -qF 'export function isLockedGatingFile(' "$top/tools/harness-v2/diff-review.mjs"; then
    echo true
  else
    echo false
  fi
)" true

ok "L-132: setup-opencode bws OPENCODE_CONFIG_CONTENT, workflow line caps & planner scrubs, opencode-v2 shell:bws* deny, and L-132 ledger/docs sync" "$(
  so_lines=$(wc -l < "$ACT/setup-opencode/action.yml" | tr -d ' ')
  ag_lines=$(wc -l < "$WF/agent-v2.yml" | tr -d ' ')
  pr_lines=$(wc -l < "$WF/pr-review.yml" | tr -d ' ')
  pm_lines=$(wc -l < "$WF/pm-triage.yml" | tr -d ' ')
  l132_nf=$(awk -F'\t' '$1 == "L-132" && $2 == "2026-12-16" { print NF }' "$top/pm-work/ledger/instructions.tsv")
  pm_planner_ok=$(jq -r '[.jobs["pm-plan"].steps[] | select(.id == "planner") | (.run | contains("env -u OPENCODE_API_KEY -u OPENCODE_CONFIG_CONTENT node tools/harness-v2/pm-triage.mjs validate") and contains("env -u OPENCODE_API_KEY -u OPENCODE_CONFIG_CONTENT bash guard/scan.sh") and contains("env -u OPENCODE_API_KEY -u OPENCODE_CONFIG_CONTENT node tools/harness-v2/pm-triage.mjs build-retry-prompt"))] | (length == 1) and all' "$PMJ")
  ag_redact_ok=$(jq -r '[.jobs.worker.steps[] | select((.run // "") | contains("--redact")) | (.run | contains("OPENCODE_API_KEY=\\nOPENCODE_CONFIG_CONTENT=\\n"))] | (length == 1) and all' "$AJ")
  if [ "$so_lines" -le 120 ] && [ "$ag_lines" -le 400 ] && [ "$pr_lines" -le 150 ] && [ "$pm_lines" -le 160 ] &&
    [ "$l132_nf" = "5" ] && [ "$pm_planner_ok" = "true" ] && [ "$ag_redact_ok" = "true" ] &&
    grep -qF '"resource": "shell:bws*"' "$top/tools/harness-v2/opencode-v2.jsonc" &&
    grep -qF '"resource": "edit:.opencode/*"' "$top/tools/harness-v2/opencode-v2.jsonc" &&
    grep -qF '"action": "plugin.use", "resource": "/*"' "$top/tools/harness-v2/opencode-v2.jsonc" &&
    grep -qF '"action": "edit", "resource": ".opencode/*"' "$top/tools/harness-v2/opencode-v2.jsonc" &&
    ! grep -qE '"plugins"[[:space:]]*:' "$top/tools/harness-v2/opencode-v2.jsonc" &&
    ! grep -qF "{ action: 'plugin.use', resource: '*', effect: 'deny' }" "$top/tools/harness-v2/llm-review.mjs" &&
    grep -qF "{ action: 'plugin.use', resource: '/*', effect: 'deny' }" "$top/tools/harness-v2/llm-review.mjs" &&
    grep -qF "{ action: 'plugin.use', resource: 'file://*', effect: 'deny' }" "$top/tools/harness-v2/llm-review.mjs" &&
    grep -qF "{ action: 'tool.use', resource: 'shell:*', effect: 'deny' }" "$top/tools/harness-v2/llm-review.mjs" &&
    grep -qF "{ action: 'mcp.use', resource: '*', effect: 'deny' }" "$top/tools/harness-v2/llm-review.mjs" &&
    grep -qF "{ action: 'skill.use', resource: '*', effect: 'deny' }" "$top/tools/harness-v2/llm-review.mjs" &&
    grep -qF "'.opencode/'," "$top/tools/harness-v2/constants.mjs" &&
    grep -qF 'setup-opencode-bws' "$top/tools/harness-v2/constants.mjs" &&
    grep -qF "'.opencode/'," "$top/tools/harness-v2/diff-review.mjs" &&
    grep -qF "'spec/setup-opencode-bws.test.mjs'," "$top/tools/harness-v2/diff-review.mjs" &&
    grep -qF "name.startsWith('.opencode/')" "$top/tools/harness-v2/auto-merge-gate.mjs" &&
    grep -qF "n.startsWith('.opencode/')" "$top/tools/harness-v2/verify-merge-group.mjs" &&
    grep -qF '.opencode;' "$top/guard/judge.sh" &&
    grep -qF 'spec/setup-opencode-bws.test.mjs' "$top/guard/judge.sh" &&
    grep -qF 'spec/setup-opencode-bws.test.mjs' "$top/guard/flags.sh" &&
    grep -qF "grep -zqE '^\\.opencode/'" "$WF/agent-v2.yml" &&
    ! grep -qF 'plugins under .opencode/ stay tracked' "$top/.gitignore" &&
    grep -qF 'L-132' "$top/AGENTS.md" &&
    grep -qF 'BWS_ACCESS_TOKEN' "$top/AGENTS.md" &&
    grep -qF 'L-132' "$top/pm-work/AGENTS.md" &&
    grep -qF 'L-132' "$top/docs/HARNESS_V2.md"; then
    echo true
  else
    echo false
  fi
)" true

ok "L-133b: Trusted-Operator Data-Only setup-external-extra (<=120 lines, detached origin/main helper + scrubbed AWS/GITHUB_OUTPUT + origin/main extract-external-extra.sh) and 5-file REVIEW_GATE_FILES hold" "$(
  see_lines=$(wc -l < "$ACT/setup-external-extra/action.yml" | tr -d ' ')
  l133_nf=$(awk -F'\t' '$1 == "L-133" && $2 == "2026-12-16" { print NF }' "$top/pm-work/ledger/instructions.tsv")
  see_ok=$(jq -r '
    [
      ([.runs.steps[] | ((.if // "") | contains("github.event_name != '\''merge_group'\''"))] | all),
      ([.runs.steps[] | select(.id == "extra-keys" and ((.env // {}) | length == 0) and ((.run // "") | contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach \"$tm\" \"$ref\"") and contains("env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY node \"$tm/tools/harness-v2/external-extra-mode.mjs\"") and contains("bash \"$tm/tools/harness-v2/extract-external-extra.sh\" --keys \"$data_dir/ci/external-extra.tsv\" \"$data_dir/ci/artifacts.lock\" \"$tm/tools/harness-v2/extract-external-extra.sh\"") and (contains("node tools/harness-v2/") | not) and (contains("bash tools/harness-v2/") | not)))] | length == 1),
      ([.runs.steps[] | select(((.env // {}) | has("AWS_ACCESS_KEY_ID") and has("AWS_SECRET_ACCESS_KEY")) and (.run != null) and ((.run | contains("GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add --detach \"$tm\" \"$ref\"") and contains("env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY node \"$tm/tools/harness-v2/external-extra-mode.mjs\"") and contains("bash \"$tm/tools/harness-v2/extract-external-extra.sh\" \"${p%%:*}\" lift/out-app/external-extra \"$data_dir/ci/external-extra.tsv\" \"$data_dir/ci/artifacts.lock\"") and (contains("node tools/harness-v2/") | not) and (contains("bash tools/harness-v2/") | not))))] | length == 1)
    ] | all
  ' "$T/act-setup-external-extra.json")
  amg="$top/tools/harness-v2/auto-merge-gate.mjs"
  eem="$top/tools/harness-v2/external-extra-mode.mjs"
  if [ "$see_lines" -le 120 ] && [ "$l133_nf" = "5" ] && [ "$see_ok" = "true" ] &&
    [ -f "$eem" ] &&
    grep -qF "from './constants.mjs'" "$eem" &&
    grep -qF 'export function evaluateExternalExtraMode(' "$eem" &&
    grep -qF 'const isMain =' "$eem" &&
    grep -qF "'.github/actions/setup-external-extra/action.yml'," "$amg" &&
    grep -qF "'tools/harness-v2/extract-external-extra.sh'," "$amg" &&
    grep -qF "'tools/harness-v2/external-extra-mode.mjs'," "$amg" &&
    grep -qF "'ci/external-extra.tsv'," "$amg" &&
    grep -qF "'ci/artifacts.lock'," "$amg" &&
    grep -qF 'L-133b' "$top/AGENTS.md" &&
    grep -qF 'L-133b' "$top/pm-work/AGENTS.md" &&
    grep -qF 'L-133b' "$top/docs/HARNESS_V2.md" &&
    grep -qF 'tools/harness-v2/external-extra-mode.mjs' "$top/docs/HARNESS_V2.md"; then
    echo true
  else
    echo false
  fi
)" true

# 10h. Behavioral offline test of run-e2e e2e-mode inline trust evaluator (imports strictly from $tm origin/main, zero workspace-HEAD .mjs execution)
ok "run-e2e e2e-mode inline evaluator permits trusted operator tools/e2e/ edits and fails closed on worker/dependabot/fork/mixed-e2e/truncated/missing-sha cases" "$(
  js_code=$(jq -r '.runs.steps[] | select(.id == "e2e-mode") | .run' "$T/act-run-e2e.json" | sed -n "s/.*node --input-type=module -e '\(.*\)' && use_head=true.*/\1/p")
  [ -n "$js_code" ] || { echo missing-js; exit 0; }
  mock_bin="$T/e2e-mode-bin"; mkdir -p "$mock_bin"
  cat > "$mock_bin/gh" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"api graphql"*) cat "$MOCK_GRAPHQL" ;;
  *"/pulls/100/files"*) cat "$MOCK_FILES_100" ;;
  *"/pulls/100"*) cat "$MOCK_PR_100" ;;
  *"/pulls/200/files"*) cat "$MOCK_FILES_200" ;;
  *"/pulls/200"*) cat "$MOCK_PR_200" ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac
EOF
  chmod +x "$mock_bin/gh"
  run_eval() {
    local ev_name="$1" ev_json="$2"
    printf '%s' "$ev_json" > "$T/ev.json"
    PATH="$mock_bin:$PATH" TRUSTED_MAIN="$top" GITHUB_REPOSITORY="signature-studio/signature-studio" \
      GITHUB_EVENT_NAME="$ev_name" GITHUB_EVENT_PATH="$T/ev.json" \
      node --input-type=module -e "$js_code" >/dev/null 2>&1 && echo allow || echo deny
  }
  sha="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  pr_op='{"number":100,"isCrossRepository":false,"changed_files":1,"head":{"ref":"harness/fix-r22","repo":{"full_name":"signature-studio/signature-studio"}},"base":{"ref":"main","repo":{"full_name":"signature-studio/signature-studio"}},"user":{"login":"pycabbage","type":"User"}}'
  pr_worker='{"number":200,"isCrossRepository":false,"changed_files":1,"head":{"ref":"agent/issue-99","repo":{"full_name":"signature-studio/signature-studio"}},"base":{"ref":"main","repo":{"full_name":"signature-studio/signature-studio"}},"user":{"login":"oc-worker-for-signature-studio[bot]","type":"Bot"}}'
  pr_fork='{"number":100,"isCrossRepository":true,"changed_files":1,"head":{"ref":"harness/fix","repo":{"full_name":"evil/signature-studio"}},"base":{"ref":"main","repo":{"full_name":"signature-studio/signature-studio"}},"user":{"login":"pycabbage","type":"User"}}'
  pr_op_agent='{"number":100,"isCrossRepository":false,"changed_files":1,"head":{"ref":"agent/issue-1","repo":{"full_name":"signature-studio/signature-studio"}},"base":{"ref":"main","repo":{"full_name":"signature-studio/signature-studio"}},"user":{"login":"pycabbage","type":"User"}}'
  pr_op_bot='{"number":100,"isCrossRepository":false,"changed_files":1,"head":{"ref":"harness/fix","repo":{"full_name":"signature-studio/signature-studio"}},"base":{"ref":"main","repo":{"full_name":"signature-studio/signature-studio"}},"user":{"login":"pycabbage","type":"Bot"}}'
  pr_op_other_base='{"number":100,"isCrossRepository":false,"changed_files":1,"head":{"ref":"harness/fix","repo":{"full_name":"signature-studio/signature-studio"}},"base":{"ref":"agent/issue-99","repo":{"full_name":"signature-studio/signature-studio"}},"user":{"login":"pycabbage","type":"User"}}'
  export MOCK_GRAPHQL="$T/gql.json" MOCK_PR_100="$T/pr100.json" MOCK_FILES_100="$T/f100.json" MOCK_PR_200="$T/pr200.json" MOCK_FILES_200="$T/f200.json"
  printf '%s' "$pr_op" > "$MOCK_PR_100"; printf '%s' '[{"filename":"tools/e2e/scenarios/regression/r22-riff-notes-added.mjs"}]' > "$MOCK_FILES_100"
  printf '%s' "$pr_worker" > "$MOCK_PR_200"; printf '%s' '[{"filename":"app/src/main.ts"}]' > "$MOCK_FILES_200"
  printf '%s' '{"data":{"repository":{"mergeQueue":{"entries":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"headCommit":{"oid":"'"$sha"'"},"pullRequest":{"number":100}}]}}}}}' > "$MOCK_GRAPHQL"
  res=()
  res+=("$(run_eval pull_request "{\"pull_request\":$pr_op}")")
  res+=("$(run_eval pull_request "{\"pull_request\":$pr_worker}")")
  res+=("$(run_eval pull_request "{\"pull_request\":$pr_fork}")")
  res+=("$(run_eval pull_request "{\"pull_request\":$pr_op_agent}")")
  res+=("$(run_eval pull_request "{\"pull_request\":$pr_op_bot}")")
  res+=("$(run_eval pull_request "{\"pull_request\":$pr_op_other_base}")")
  printf '%s' '[{"filename":"app/src/main.ts"}]' > "$MOCK_FILES_100"
  res+=("$(run_eval pull_request "{\"pull_request\":$pr_op}")")
  printf '%s' '[{"filename":"tools/e2e/scenarios/regression/r22-riff-notes-added.mjs"}]' > "$MOCK_FILES_100"
  mg_ev="{\"merge_group\":{\"head_sha\":\"$sha\",\"head_ref\":\"refs/heads/gh-readonly-queue/main/pr-100-abc\",\"base_ref\":\"refs/heads/main\"}}"
  res+=("$(run_eval merge_group "$mg_ev")")
  printf '%s' '{"data":{"repository":{"mergeQueue":{"entries":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"headCommit":{"oid":"1111111111111111111111111111111111111111"},"pullRequest":{"number":200}},{"headCommit":{"oid":"'"$sha"'"},"pullRequest":{"number":100}}]}}}}}' > "$MOCK_GRAPHQL"
  res+=("$(run_eval merge_group "$mg_ev")")
  printf '%s' '[{"filename":"tools/e2e/scenarios/regression/r99-new.mjs"}]' > "$MOCK_FILES_200"
  res+=("$(run_eval merge_group "$mg_ev")")
  printf '%s' '[{"filename":"app/src/main.ts"}]' > "$MOCK_FILES_200"
  printf '%s' '{"number":100,"isCrossRepository":false,"changed_files":2,"head":{"ref":"harness/fix-r22","repo":{"full_name":"signature-studio/signature-studio"}},"base":{"ref":"main","repo":{"full_name":"signature-studio/signature-studio"}},"user":{"login":"pycabbage","type":"User"}}' > "$MOCK_PR_100"
  res+=("$(run_eval merge_group "$mg_ev")")
  printf '%s' "$pr_op" > "$MOCK_PR_100"
  printf '%s' '{"data":{"repository":{"mergeQueue":{"entries":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"headCommit":{"oid":"2222222222222222222222222222222222222222"},"pullRequest":{"number":100}}]}}}}}' > "$MOCK_GRAPHQL"
  res+=("$(run_eval merge_group "$mg_ev")")
  IFS=','; echo "${res[*]}"
)" "allow,deny,deny,deny,deny,deny,deny,allow,allow,deny,deny,deny"

# 10i. Behavioral offline test of run-e2e judge.jq unconditional fail-closed origin/main pin under use_head=true
ok "run-e2e judge.jq pin unconditionally uses origin/main:tools/e2e/judge.jq (ignores HEAD judge edits) and exits non-zero when origin/main is missing" "$(
  step_run=$(jq -r '.runs.steps[] | select((.run // "") | contains("origin/main:tools/e2e/judge.jq")) | .run' "$T/act-run-e2e.json")
  judge_line=$(printf '%s\n' "$step_run" | grep -F 'origin/main:tools/e2e/judge.jq' | head -n 1)
  [ -n "$judge_line" ] || { echo missing-judge-line; exit 0; }
  pin_script=$(printf '%s\n' "$judge_line" | sed -e 's/\${{ steps\.e2e-mode\.outputs\.use_head }}/true/g' -e 's/\${{ inputs\.report-only }}/false/g')
  jrepo="$T/judge-pin-repo"; rm -rf "$jrepo"; mkdir -p "$jrepo/tools/e2e"
  git -C "$jrepo" init -q -b main
  git -C "$jrepo" config user.email test@example.invalid
  git -C "$jrepo" config user.name test
  printf 'all(.ok == true)\n' > "$jrepo/tools/e2e/judge.jq"
  git -C "$jrepo" add tools/e2e/judge.jq && git -C "$jrepo" commit -q -m init
  git -C "$jrepo" update-ref refs/remotes/origin/main HEAD
  # Tamper HEAD judge.jq to always pass (`true`), while e2e.jsonl has a failing scenario (`ok:false`) -> must STILL fail via origin/main judge!
  printf 'true\n' > "$jrepo/tools/e2e/judge.jq"
  git -C "$jrepo" commit -q -am tamper
  jtmp="$T/judge-pin-tmp"; rm -rf "$jtmp"; mkdir -p "$jtmp"
  printf '{"ok":false}\n' > "$jtmp/e2e.jsonl"
  r1=0; (cd "$jrepo" && RUNNER_TEMP="$jtmp" bash -euo pipefail -c "$pin_script") >/dev/null 2>&1 || r1=$?
  printf '{"ok":true}\n' > "$jtmp/e2e.jsonl"
  r2=0; (cd "$jrepo" && RUNNER_TEMP="$jtmp" bash -euo pipefail -c "$pin_script") >/dev/null 2>&1 || r2=$?
  # Delete origin/main ref -> must fail closed with non-zero exit even when e2e.jsonl has ok:true and HEAD judge.jq is true!
  git -C "$jrepo" update-ref -d refs/remotes/origin/main
  r3=0; (cd "$jrepo" && RUNNER_TEMP="$jtmp" bash -euo pipefail -c "$pin_script") >/dev/null 2>&1 || r3=$?
  echo "fail_tampered=$((r1 != 0 ? 1 : 0)),pass_valid=$((r2 == 0 ? 1 : 0)),fail_closed_missing_ref=$((r3 != 0 ? 1 : 0))"
)" "fail_tampered=1,pass_valid=1,fail_closed_missing_ref=1"

# 10j. agent-v2 worker E2E runtime setup (setup-worker-e2e: read-only R2 npm-e2e/playwright-chromium/demo restores, scrubbed tools/e2e install, line caps & behavioral offline verification)
ok "agent-v2 & setup-worker-e2e: read-only R2 cache parity with run-e2e, scrubbed tools/e2e + Playwright miss fallback + demo staging, and strict line caps (<=400 / <=120)" "$(
  ag_lines=$(wc -l < "$WF/agent-v2.yml" | tr -d ' ')
  swe_lines=$(wc -l < "$ACT/setup-worker-e2e/action.yml" | tr -d ' ')
  jq_ok=$(jq -s -r '
    .[0] as $ag | .[1] as $swe | .[2] as $re2e |
    $ag.jobs.worker.steps as $ws |
    ($ws | map(.id == "branch") | index(true)) as $bi |
    ($ws | map((.uses == "runs-on/cache/restore@v5.0.7") and (.with.path == "lift/out-app/bundle")) | index(true)) as $ebi |
    ($ws | map(.uses == "$/.github/actions/setup-worker-e2e") | index(true)) as $swei |
    ($ws | map((.run // "") | contains("npm ci --prefix app")) | index(true)) as $appi |
    ($ws | map(.uses == "$/.github/actions/setup-opencode") | index(true)) as $opi |
    ($ws | map(.id == "agent") | index(true)) as $agi |
    ($ws | map(.id == "judge") | index(true)) as $jdi |
    ([$re2e.runs.steps[] | select(.uses == "runs-on/cache@v5.0.7" or .uses == "runs-on/cache/restore@v5.0.7") | {path: .with.path, key: .with.key, restoreKeys: (.with["restore-keys"] // null)}]) as $e2e_caches |
    ([$swe.runs.steps[] | select(.uses == "runs-on/cache/restore@v5.0.7") | {path: .with.path, key: .with.key, restoreKeys: (.with["restore-keys"] // null), failOnMiss: (.with["fail-on-cache-miss"] // false)}]) as $swe_caches |
    [
      ($bi != null and $ebi != null and $swei != null and $appi != null and $opi != null and $agi != null and $jdi != null and $bi < $ebi and $ebi < $swei and $swei < $appi and $appi < $opi and $opi < $agi and $agi < $jdi),
      ($ws[$swei].if == null and ($ws[$swei].with | keys | sort) == ["main-sha","r2-key-id","r2-secret-key"] and $ws[$swei].with["r2-key-id"] == "${{ secrets.R2_CACHE_ASSETS_ACCESS_KEY_ID }}" and $ws[$swei].with["r2-secret-key"] == "${{ secrets.R2_CACHE_ASSETS_SECRET_ACCESS_KEY }}" and $ws[$swei].with["main-sha"] == "${{ steps.prep.outputs.main_sha }}"),
      ([$ws[] | select(.uses == "$/.github/actions/setup-r2") | ((.with // {})["cache-dependency-path"] == null)] | (length == 1) and all),
      (($swe | tostring) | test("R2_ARTIFACT_|r2-art|GH_APP_|GH_REVIEW_APP_|APP_PRIVATE_KEY|botid|mint-app-token|runs-on/cache@|runs-on/cache/save|aws[[:space:]]+s3") | not),
      (($swe.inputs | keys | sort) == ["main-sha","r2-key-id","r2-secret-key"]),
      ([$swe.runs.steps[] | select(.uses != null) | .uses == "runs-on/cache/restore@v5.0.7"] | (length == 3) and all),
      (($swe_caches | length) == 3 and ($swe_caches | all(.failOnMiss == false))),
      ([$swe_caches[] | {path, key, restoreKeys} as $c | ($e2e_caches | index($c) != null)] | (length == 3) and all),
      ([$swe_caches[] | select(.path == "~/.cache/ms-playwright") | (.key | startswith("playwright-chromium-")) and (.restoreKeys == null)] | (length == 1) and all),
      ([$swe_caches[] | select(.path == "lift/out-app/host-extra/resources/Data/Demo projects") | (.key | startswith("demo-")) and (.restoreKeys == null)] | (length == 1) and all),
      ([$swe.runs.steps[] | select(.id == "lock-keys") | (.env.MAIN_SHA == "${{ inputs.main-sha }}") and (.run | contains("ACTIONS_ID_TOKEN_REQUEST_TOKEN") and contains("ACTIONS_ID_TOKEN_REQUEST_URL") and contains("^[0-9a-f]{40}$") and contains("worktree add --detach \"$tm\" \"$MAIN_SHA\"") and contains("run-engine-assets.sh\" --keys \"$tm/ci/artifacts.lock\""))] | (length == 1) and all),
      ([$swe.runs.steps[] | select(.run != null and .id != "lock-keys") | (.env.PW_CACHE_HIT == "${{ steps.pw-cache.outputs.cache-hit }}") and (.run | contains("exec env -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL") and contains("-u ACTIONS_RUNTIME_TOKEN") and contains("-u GITHUB_ENV -u GITHUB_PATH -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY") and contains("-u GH_TOKEN -u GITHUB_TOKEN") and contains("npm ci --prefix tools/e2e") and contains("npx --prefix tools/e2e playwright install chromium") and contains("lift/out-app/host-extra/resources/Data/Demo projects") and contains("lift/out-app/host/resources/Data/"))] | (length == 1) and all)
    ] | all
  ' "$AJ" "$T/act-setup-worker-e2e.json" "$T/act-run-e2e.json")
  [ "$ag_lines" -le 400 ] && [ "$swe_lines" -le 120 ] && [ "$jq_ok" = "true" ] && echo true || echo "false(ag=$ag_lines,swe=$swe_lines,jq=$jq_ok)"
)" true

ok "setup-worker-e2e behavioral offline test: scrubs all 13 env vars on npm/npx, skips Playwright download on hit, installs on miss/empty cache, stages demos & validates lock-keys" "$(
  inst_sh="$T/swe-install.sh"; lock_sh="$T/swe-lock.sh"
  jq -r '.runs.steps[] | select(.run != null and .id != "lock-keys") | .run' "$T/act-setup-worker-e2e.json" > "$inst_sh"
  jq -r '.runs.steps[] | select(.id == "lock-keys") | .run' "$T/act-setup-worker-e2e.json" > "$lock_sh"
  chmod +x "$inst_sh" "$lock_sh"
  stub_bin="$T/swe-bin"; mkdir -p "$stub_bin"
  cat > "$stub_bin/npm" <<'EOF'
#!/usr/bin/env bash
for v in ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_RUNTIME_TOKEN ACTIONS_RUNTIME_URL ACTIONS_CACHE_URL ACTIONS_RESULTS_URL ACTIONS_CACHE_SERVICE_V2 GITHUB_ENV GITHUB_PATH GITHUB_OUTPUT GITHUB_STEP_SUMMARY GH_TOKEN GITHUB_TOKEN; do
  if [ -n "${!v+x}" ]; then echo "LEAK:$v" >> "$STUB_LOG"; exit 91; fi
done
printf 'npm %s\n' "$*" >> "$STUB_LOG"
EOF
  cat > "$stub_bin/npx" <<'EOF'
#!/usr/bin/env bash
for v in ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_RUNTIME_TOKEN ACTIONS_RUNTIME_URL ACTIONS_CACHE_URL ACTIONS_RESULTS_URL ACTIONS_CACHE_SERVICE_V2 GITHUB_ENV GITHUB_PATH GITHUB_OUTPUT GITHUB_STEP_SUMMARY GH_TOKEN GITHUB_TOKEN; do
  if [ -n "${!v+x}" ]; then echo "LEAK:$v" >> "$STUB_LOG"; exit 92; fi
done
printf 'npx %s\n' "$*" >> "$STUB_LOG"
EOF
  chmod +x "$stub_bin/npm" "$stub_bin/npx"
  run_inst() {
    local dir="$1" pw_hit="$2"
    local logf="$dir/stub.log"
    : > "$logf"
    (
      cd "$dir/ws"
      PATH="$stub_bin:$PATH" HOME="$dir/home" STUB_LOG="$logf" PW_CACHE_HIT="$pw_hit" \
        ACTIONS_ID_TOKEN_REQUEST_TOKEN=tok ACTIONS_ID_TOKEN_REQUEST_URL=http://127.0.0.1 \
        ACTIONS_RUNTIME_TOKEN=rt ACTIONS_RUNTIME_URL=http://127.0.0.1 \
        ACTIONS_CACHE_URL=http://127.0.0.1 ACTIONS_RESULTS_URL=http://127.0.0.1 ACTIONS_CACHE_SERVICE_V2=1 \
        GITHUB_ENV="$dir/gh_env" GITHUB_PATH="$dir/gh_path" GITHUB_OUTPUT="$dir/gh_out" GITHUB_STEP_SUMMARY="$dir/gh_sum" \
        GH_TOKEN=ghs_x GITHUB_TOKEN=ghs_y \
        bash "$inst_sh"
    )
  }
  # Case 1: Playwright cache hit + Demo projects present -> npm ci runs scrubbed, npx skipped, Demo projects staged
  c1="$T/swe-c1"; mkdir -p "$c1/ws/lift/out-app/host-extra/resources/Data/Demo projects/Demo songs" "$c1/home/.cache/ms-playwright/chromium-1"
  printf 'flp' > "$c1/ws/lift/out-app/host-extra/resources/Data/Demo projects/Demo songs/Asher Postman - Future House.flp"
  c1_ok=0
  if run_inst "$c1" true >/dev/null 2>&1 &&
    [ "$(cat "$c1/stub.log")" = "npm ci --prefix tools/e2e" ] &&
    [ -f "$c1/ws/lift/out-app/host/resources/Data/Demo projects/Demo songs/Asher Postman - Future House.flp" ]; then
    c1_ok=1
  fi
  # Case 2: Playwright cache miss + Demo projects missing -> npm ci & npx playwright install chromium run scrubbed, non-fatal warning
  c2="$T/swe-c2"; mkdir -p "$c2/ws" "$c2/home"
  c2_out=$(run_inst "$c2" false 2>&1); c2_rc=$?
  c2_ok=0
  if [ "$c2_rc" -eq 0 ] &&
    [ "$(tr '\n' '|' < "$c2/stub.log")" = "npm ci --prefix tools/e2e|npx --prefix tools/e2e playwright install chromium|" ] &&
    grep -qF '::warning::setup-worker-e2e: demo projects cache miss' <<<"$c2_out"; then
    c2_ok=1
  fi
  # Case 3: Playwright cache-hit=true but empty ms-playwright dir -> defensive fallback installs chromium
  c3="$T/swe-c3"; mkdir -p "$c3/ws" "$c3/home/.cache/ms-playwright"
  c3_ok=0
  if run_inst "$c3" true >/dev/null 2>&1 &&
    [ "$(tr '\n' '|' < "$c3/stub.log")" = "npm ci --prefix tools/e2e|npx --prefix tools/e2e playwright install chromium|" ]; then
    c3_ok=1
  fi
  # Case 4: lock-keys short-circuits when host-extra Demo songs already present, and fails closed on invalid MAIN_SHA when absent
  c4="$T/swe-c4"; mkdir -p "$c4/ws/lift/out-app/host-extra/resources/Data/Demo projects/Demo songs" "$c4/ws2"
  c4_ok=0
  if (cd "$c4/ws" && ACTIONS_ID_TOKEN_REQUEST_TOKEN=tok ACTIONS_ID_TOKEN_REQUEST_URL=http://127.0.0.1 MAIN_SHA=bad GITHUB_OUTPUT="$c4/out1" bash "$lock_sh") >/dev/null 2>&1 &&
    grep -qx 'have_demo=true' "$c4/out1" &&
    ! (cd "$c4/ws2" && ACTIONS_ID_TOKEN_REQUEST_TOKEN=tok ACTIONS_ID_TOKEN_REQUEST_URL=http://127.0.0.1 MAIN_SHA=not-a-sha GITHUB_OUTPUT="$c4/out2" bash "$lock_sh") >/dev/null 2>&1; then
    c4_ok=1
  fi
  echo "hit=$c1_ok,miss=$c2_ok,empty_pw=$c3_ok,lock_keys=$c4_ok"
)" "hit=1,miss=1,empty_pw=1,lock_keys=1"

# 10k. Shallow --depth=N git fetch refspec race prevention (structural invariant + real git MQ merge race reproduction)
ok "shallow git fetch refspecs across all workflows, composite actions & harness scripts MUST use leading '+' force prefix" "$("$PY" -c '
import glob, os, re, sys, yaml
top = sys.argv[1]
bad = []
forced = 0
refspec_re = re.compile(r"""["\x27]?(\+?)refs/heads/[^"\x27\s:;]+:refs/remotes/[^"\x27\s:;]+["\x27]?""")
def check_script(label, text):
    global forced
    if not isinstance(text, str):
        return
    flat = re.sub(r"\\\r?\n", " ", text)
    for seg in re.split(r"\r?\n|;;|;|&&|\|\|", flat):
        if re.search(r"\bgit\b.*\bfetch\b", seg) and re.search(r"--depth(?:=|\s+)\d+", seg):
            for m in refspec_re.finditer(seg):
                if m.group(1) == "+":
                    forced += 1
                else:
                    bad.append(f"{label}:{m.group(0)}")
for pat in (".github/workflows/*.yml", ".github/workflows/*.yaml"):
    for p in sorted(glob.glob(os.path.join(top, pat))):
        rel = os.path.relpath(p, top)
        d = yaml.safe_load(open(p, encoding="utf-8")) or {}
        for jn, j in (d.get("jobs") or {}).items():
            for i, s in enumerate((j or {}).get("steps") or []):
                check_script(f"{rel}:{jn}[{i}]", (s or {}).get("run"))
for pat in (".github/actions/*/action.yml", ".github/actions/*/action.yaml"):
    for p in sorted(glob.glob(os.path.join(top, pat))):
        rel = os.path.relpath(p, top)
        d = yaml.safe_load(open(p, encoding="utf-8")) or {}
        for i, s in enumerate(((d.get("runs") or {}).get("steps")) or []):
            check_script(f"{rel}[{i}]", (s or {}).get("run"))
for p in sorted(glob.glob(os.path.join(top, "tools/harness-v2/*.sh"))):
    rel = os.path.relpath(p, top)
    check_script(rel, open(p, encoding="utf-8").read())
print("ok" if (not bad and forced >= 10) else f"bad={bad},forced={forced}")
' "$top")" ok

ok "behavioral git shallow fetch race: non-forced --depth=1 rejects advanced origin/main while '+' refspec updates cleanly and preserves diff + detached worktree" "$(
  r="$T/shallow-fetch-race"; rm -rf "$r"; mkdir -p "$r"
  git init -q --bare "$r/remote.git"
  git clone -q "$r/remote.git" "$r/work" 2>/dev/null
  git -C "$r/work" config user.email test@example.invalid
  git -C "$r/work" config user.name test
  git -C "$r/work" checkout -q -b main
  mkdir -p "$r/work/tools/e2e"
  printf 'export default 1;\n' > "$r/work/tools/e2e/run.mjs"
  printf 'all(.ok == true)\n' > "$r/work/tools/e2e/judge.jq"
  printf 'v1\n' > "$r/work/app.txt"
  git -C "$r/work" add -A && git -C "$r/work" commit -q -m M0
  git -C "$r/work" push -q origin main
  m0=$(git -C "$r/work" rev-parse HEAD)
  # Prepare M1 (MQ #1) and speculative MQ #2 commit branching from M1, while remote main stays at M0 initially
  printf 'mq1\n' > "$r/work/mq1.txt"
  git -C "$r/work" add -A && git -C "$r/work" commit -q -m M1
  m1=$(git -C "$r/work" rev-parse HEAD)
  git -C "$r/work" checkout -q -b gh-readonly-queue/main/pr-2202-test "$m1"
  printf 'v2\n' > "$r/work/app.txt"
  git -C "$r/work" add -A && git -C "$r/work" commit -q -m MQ2
  git -C "$r/work" push -q origin gh-readonly-queue/main/pr-2202-test
  mq2=$(git -C "$r/work" rev-parse HEAD)
  # Runner shallow checkout (fetch-depth: 1 of MQ #2 speculative ref) + initial setup-r2 fetch of origin/main at M0
  mkdir -p "$r/runner"
  git -C "$r/runner" init -q
  git -C "$r/runner" remote add origin "file://$r/remote.git"
  git -C "$r/runner" fetch -q --no-tags --depth=1 origin +refs/heads/gh-readonly-queue/main/pr-2202-test:refs/remotes/origin/gh-readonly-queue/main/pr-2202-test
  git -C "$r/runner" checkout -q --detach FETCH_HEAD
  git -C "$r/runner" fetch -q --no-tags --depth=1 origin +refs/heads/main:refs/remotes/origin/main
  init_ok=$([ "$(git -C "$r/runner" rev-parse origin/main)" = "$m0" ] && echo 1 || echo 0)
  # Advance remote main from M0 -> M1 mid-job (simulating MQ #1 merge before run-e2e/run-perf-gate executes)
  git -C "$r/work" push -q origin "$m1:refs/heads/main"
  # Without '+': must reject as non-fast-forward and leave origin/main at M0
  rc_noforce=0
  git -C "$r/runner" fetch --no-tags --depth=1 origin refs/heads/main:refs/remotes/origin/main >"$r/noforce.log" 2>&1 || rc_noforce=$?
  noforce_rejected=$([ "$rc_noforce" -ne 0 ] && grep -qi 'non-fast-forward' "$r/noforce.log" && [ "$(git -C "$r/runner" rev-parse origin/main)" = "$m0" ] && echo 1 || echo 0)
  # With '+': must succeed, update origin/main to M1, preserve HEAD at MQ2, and support 2-dot diff + detached worktree + git show
  rc_force=0
  git -C "$r/runner" fetch --no-tags --depth=1 origin +refs/heads/main:refs/remotes/origin/main >"$r/force.log" 2>&1 || rc_force=$?
  force_ok=$([ "$rc_force" -eq 0 ] && [ "$(git -C "$r/runner" rev-parse origin/main)" = "$m1" ] && [ "$(git -C "$r/runner" rev-parse HEAD)" = "$mq2" ] && echo 1 || echo 0)
  d_same=0; git -C "$r/runner" diff --quiet origin/main HEAD -- tools/e2e/ || d_same=$?
  d_diff=0; git -C "$r/runner" diff --quiet origin/main HEAD -- app.txt || d_diff=$?
  diff_ok=$([ "$d_same" -eq 0 ] && [ "$d_diff" -eq 1 ] && echo 1 || echo 0)
  wt_ok=0
  if GIT_NO_REPLACE_OBJECTS=1 git -C "$r/runner" -c core.fsmonitor=false -c core.hooksPath=/dev/null worktree add -q --detach "$r/tm" origin/main &&
    [ "$(git -C "$r/tm" rev-parse HEAD)" = "$m1" ] &&
    [ "$(cat "$r/tm/mq1.txt")" = "mq1" ] &&
    [ "$(git -C "$r/runner" show origin/main:tools/e2e/judge.jq)" = "all(.ok == true)" ]; then
    wt_ok=1
  fi
  git -C "$r/runner" worktree remove --force "$r/tm" 2>/dev/null || rm -rf "$r/tm"
  echo "init=$init_ok,noforce_rejected=$noforce_rejected,force=$force_ok,diff=$diff_ok,worktree=$wt_ok"
)" "init=1,noforce_rejected=1,force=1,diff=1,worktree=1"

# 11. Node syntax & unit tests for Harness V2 modules, perf-gate, task-accept, select-targets, ab-gates, e2e tests
ok_node() {
  local label="$1" rc=0 log="$T/node-test.log"
  shift
  (cd "$top" && "$@" >"$log" 2>&1) || rc=$?
  ok "$label" "$rc" 0
  if [ "$rc" -ne 0 ] && [ -s "$log" ]; then
    if grep -qF '✖ failing tests:' "$log"; then
      awk '/✖ failing tests:/{p=1} p && NF { print "  | " $0; if (++n >= 16) exit }' "$log"
    elif grep -qE '^(not ok |✖ )' "$log"; then
      grep -E -A 6 '^(not ok |✖ )' "$log" | awk 'NF { print "  | " $0; if (++n >= 16) exit }'
    else
      awk 'NF' "$log" | tail -n 16 | sed 's/^/  | /'
    fi
  fi
}
for js in "$top"/tools/harness-v2/*.mjs "$top"/tools/perf-gate/*.mjs "$top"/tools/select-targets.mjs "$top"/tools/task-accept.mjs "$top"/tools/ab/gates.mjs; do
  ok "node --check $(basename "$js")" "$(node --check "$js" >/dev/null 2>&1; echo $?)" 0
done
if [ "$workflow_only" -eq 0 ]; then
  # Run spec/harness-v2.test.mjs under the scrubbed agent-v2 judge env (issue_comment + GIT_CONFIG_GLOBAL=/dev/null + no GH tokens)
  # so ambient CI/git env regressions fail fast in Tier-0 instead of only inside agent-v2 guard/judge.sh.
  ok_node "node --test spec/harness-v2.test.mjs" \
    env -u GH_TOKEN -u GITHUB_TOKEN -u GH_CONFIG_DIR \
    -u NODE_TEST_CONTEXT -u NODE_TEST_WORKER_ID \
    GITHUB_EVENT_NAME=issue_comment \
    JUDGE_IN_SPEC=1 \
    GIT_NO_REPLACE_OBJECTS=1 \
    GIT_CONFIG_NOSYSTEM=1 \
    GIT_CONFIG_GLOBAL=/dev/null \
    GIT_ATTR_NOSYSTEM=1 \
    GIT_CONFIG_PARAMETERS="'diff.noprefix=false' 'diff.mnemonicPrefix=false' 'diff.renames=false' 'core.quotePath=false' 'core.fsmonitor=false' 'core.hooksPath=/dev/null' 'core.attributesFile=/dev/null'" \
    node --test spec/harness-v2.test.mjs
  wf_pure_specs=()
  for _spec in "$top"/spec/*.test.mjs "$top"/tools/e2e/test/*.test.mjs "$top"/pm-work/tools/gen-wave-plugins.test.mjs; do
    [ -f "$_spec" ] || continue
    _rel="${_spec#"$top"/}"
    case "$_rel" in
      spec/harness-v2.test.mjs|spec/external-extract.test.mjs|spec/external-inno-legacy.test.mjs|spec/external-inno-small.test.mjs)
        continue
        ;;
      spec/project-bridge.test.mjs)
        [ -d "$top/pm-work/project-bridge/node_modules" ] || continue
        ;;
    esac
    wf_pure_specs+=("$_rel")
  done
  unset _spec _rel
  ok "pure-repo spec discovery non-empty (T-02)" "$([ "${#wf_pure_specs[@]}" -gt 0 ] && echo yes || echo no)" yes
  ok_node "node --test pure-repo specs (${#wf_pure_specs[@]} files)" \
    env -u GH_TOKEN -u GITHUB_TOKEN -u GH_CONFIG_DIR \
    -u NODE_TEST_CONTEXT -u NODE_TEST_WORKER_ID \
    node --test "${wf_pure_specs[@]}"
fi

[ -e "$T/failed" ] && fail=1
exit $fail
