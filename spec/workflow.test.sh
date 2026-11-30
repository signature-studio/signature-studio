#!/usr/bin/env bash
# spec/workflow.test.sh : Strict GitHub Workflow Policy & Harness V2 structural invariants.
# Verifies all 4 V2 workflows + 3 Composite Actions + actions.lock:
# - ZERO workflow_run, workflow_dispatch, workflow_call, schedule, or pull_request_target.
# - Branch/PR/Issues/Projects events ONLY.
# - 100% immutable SHA pinning via actions.lock + inherently-pinned $/.github/actions/*.
# - Inline production deploy in app-ci.yml & engine-build.yml (zero standalone deploy.yml).
# - Credential isolation in agent-v2.yml, Tier-1 E2E (smoke + regression), and guard/scan.sh clean.
set -u
export GIT_CONFIG_PARAMETERS="'commit.gpgsign=false' 'tag.gpgSign=false'"
here=$(cd "$(dirname "$0")" && pwd); top=$here/..; fail=0; T=$(mktemp -d "$here/../.tmp-spec.XXXXXX")
trap 'rm -rf "$T"' EXIT
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $3, got $2"; fail=1; : > "$T/failed"; fi; }

WF=$top/.github/workflows
ACT=$top/.github/actions
REQUIRED=(engine-build.yml app-ci.yml agent-v2.yml quarantine.yml)
REMOVED=(agent.yml e2e.yml e2e-full.yml deploy.yml quarantine-nightly.yml)
ACTIONS=(setup-r2 run-e2e deploy-worker)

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

for f in "${REQUIRED[@]}"; do
  pj "$WF/$f" > "$T/$f.json" 2>"$T/$f.err"
  ok "valid YAML: $f" "$(test -s "$T/$f.json" && echo yes || echo no)" yes
  ok "deploy-lint passes: $f" "$(bash "$top/guard/deploy-lint.sh" "$WF/$f" >/dev/null 2>&1; echo $?)" 0
  # Strict Workflow Policy: ONLY Branch/PR/Issues/Projects events allowed
  ok "workflow policy events only: $f" "$(jq -r '[.on | keys[] | select(IN("push","pull_request","pull_request_review","issues","issue_comment","projects_v2_item") | not)] | length' "$T/$f.json")" 0
done

for a in "${ACTIONS[@]}"; do
  pj "$ACT/$a/action.yml" > "$T/act-$a.json" 2>"$T/act-$a.err"
  ok "valid YAML composite action: $a" "$(test -s "$T/act-$a.json" && echo yes || echo no)" yes
  ok "composite action uses: composite: $a" "$(jq -r '.runs.using' "$T/act-$a.json")" composite
  ok "deploy-lint passes composite action: $a" "$(bash "$top/guard/deploy-lint.sh" "$ACT/$a/action.yml" >/dev/null 2>&1; echo $?)" 0
done

# 3. actions.lock covers exact 4 workflows & pins every dependency to 40-char SHA
pj "$WF/actions.lock" > "$T/actions.lock.json"
ok "actions.lock tracks exact 4 workflows" \
  "$(jq -c '.workflows | keys | sort' "$T/actions.lock.json")" \
  '[".github/workflows/agent-v2.yml",".github/workflows/app-ci.yml",".github/workflows/engine-build.yml",".github/workflows/quarantine.yml"]'
ok "actions.lock pins every dep to 40-char sha1" \
  "$(jq -r '[.dependencies | to_entries[] | select((.value.commit // "") | test("^sha1-[0-9a-f]{40}$") | not)] | length' "$T/actions.lock.json")" 0
if gh actions-lock --version >/dev/null 2>&1; then
  ok "gh actions-lock --verify-local valid" \
    "$(cd "$top" && gh actions-lock --verify-local --json=valid,findings 2>/dev/null | jq -r '(.valid == true) and ((.findings | length) == 0)')" true
fi

# 4. Guard scan passes across all workflows, actions.lock, composite actions, guards, harness-v2, docs
ok "guard/scan.sh clean across Harness V2" "$(cd "$top" && bash guard/scan.sh .github/workflows/*.yml .github/workflows/actions.lock .github/actions/*/action.yml guard/*.sh tools/harness-v2/* tools/harness-v2/.textlintrc.json docs/HARNESS_V2.md >/dev/null 2>&1; echo $?)" 0

# 5. Security isolation in agent-v2.yml: worker has ZERO GH_APP_* secrets, ZERO push to main, Haiku-primary
AJ=$T/agent-v2.yml.json
ok "agent-v2: jobs are select-and-route, worker, open-pr, diff-review, report" \
  "$(jq -r '.jobs | keys | sort | join(",")' "$AJ")" "diff-review,open-pr,report,select-and-route,worker"
ok "agent-v2: worker has ZERO GH_APP_ secrets or botid" \
  "$(jq -r '.jobs.worker | tostring | test("GH_APP_|botid")' "$AJ")" false
ok "agent-v2: worker has contents:read only" \
  "$(jq -r '.jobs.worker.permissions.contents' "$AJ")" read
ok "agent-v2: open-pr pushes ONLY to agent/issue- branch (never HEAD:main)" \
  "$(grep -cE 'git push[^#]*(HEAD:main|origin[[:space:]]+main)' "$WF/agent-v2.yml")" 0
ok "agent-v2: worker skips redundant full rebuild via JUDGE_SKIP_REBUILD=1" \
  "$(grep -c 'JUDGE_SKIP_REBUILD=1' "$WF/agent-v2.yml")" 1
ok "agent-v2: diff-review runs immutable main checkout" \
  "$(jq -r '.jobs["diff-review"].steps[0].with.ref' "$AJ")" main

# 6. Decoupled CI & Composite Action reuse: zero fe-build endpoint calls; read-endpoint.mjs in setup-r2
ok "setup-r2 composite action uses tools/harness-v2/read-endpoint.mjs" "$(grep -c 'tools/harness-v2/read-endpoint.mjs' "$ACT/setup-r2/action.yml")" 1
ok "workflows & actions have ZERO fe-build endpoint calls" "$(grep -c 'fe-build endpoint' "$WF"/*.yml "$ACT"/*/action.yml | awk -F: '{s+=$2} END{print s}')" 0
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

# 8. Tier-1 PR gating runs BOTH smoke AND regression; engine-build enforces boot <=15s & startStalls == 0
for f in engine-build.yml app-ci.yml; do
  ok "$f runs --scenarios smoke" "$(grep -c -- '--scenarios smoke' "$WF/$f" | awk '{print ($1>=2)?"yes":"no"}')" yes
  ok "$f runs --scenarios regression" "$(grep -c -- '--scenarios regression' "$WF/$f" | awk '{print ($1>=2)?"yes":"no"}')" yes
done
ok "engine-build.yml gates boot elapsedMs <= 15000" "$(grep -c 'elapsedMs <= 15000' "$WF/engine-build.yml")" 1
ok "engine-build.yml gates startStalls == 0" "$(grep -c 'startStalls // 0' "$WF/engine-build.yml")" 1

# 9. Zero add-mask and zero python commands across all workflows & composite actions
ok "workflows & actions: zero add-mask" "$(grep -cF 'add-mask' "$WF"/*.yml "$ACT"/*/action.yml | awk -F: '{s+=$2} END{print s}')" 0
ok "workflows & actions: zero python commands" "$(grep -cE '(^|[^a-zA-Z0-9_])python3?(\s|$)' "$WF"/*.yml "$ACT"/*/action.yml | awk -F: '{s+=$2} END{print s}')" 0

# 10. Node syntax & unit tests for Harness V2 modules, task-accept, select-targets, ab-gates, e2e tests
for js in "$top"/tools/harness-v2/*.mjs "$top"/tools/select-targets.mjs "$top"/tools/task-accept.mjs "$top"/tools/ab/gates.mjs; do
  ok "node --check $(basename "$js")" "$(node --check "$js" >/dev/null 2>&1; echo $?)" 0
done
ok "node --test spec/harness-v2.test.mjs" "$(cd "$top" && node --test spec/harness-v2.test.mjs >/dev/null 2>&1; echo $?)" 0
ok "node --test spec/ab-gates.test.mjs" "$(cd "$top" && node --test spec/ab-gates.test.mjs >/dev/null 2>&1; echo $?)" 0
ok "node --test tools/e2e/test/*.test.mjs" "$(cd "$top" && node --test tools/e2e/test/*.test.mjs >/dev/null 2>&1; echo $?)" 0

[ -e "$T/failed" ] && fail=1
exit $fail
