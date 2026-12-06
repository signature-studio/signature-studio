#!/usr/bin/env bash
# spec/guard.test.sh : Verifies guard/ (scan.sh, flags.sh, judge.sh, deploy-lint.sh) for Harness V2.
unset JUDGE_IN_SPEC
unset RUNNER_TEMP
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_PARAMETERS="'commit.gpgsign=false' 'tag.gpgSign=false'"
here=$(cd "$(dirname "$0")" && pwd); g=$here/../guard; fail=0; T=$(mktemp -d "$here/../.tmp-spec.XXXXXX")
trap 'rm -rf "$T"' EXIT
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $3, got $2"; fail=1; : > "$T/failed"; fi; }
rc() { "$@" >/dev/null 2>&1; echo $?; }

# 1. deploy-lint.sh tests for strict GitHub Workflow Policy & Harness V2
L=$T/lint; mkdir -p "$L/w" "$L/a" "$L/x" "$L/act"
pad() { { cat "$1"; for i in $(seq 1 "$2"); do echo "# $i"; done; } > "$3"; }
SHA_CO=3d3c42e5aac5ba805825da76410c181273ba90b1
cat > "$L/good-app.yml" <<Y
name: app-ci
on:
  push:
    branches: [main]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@$SHA_CO
      - uses: \$/.github/actions/setup-r2
      - run: npm ci
Y
cat > "$L/good-agent.yml" <<Y
name: agent-v2
on:
  issues: {types: [labeled]}
jobs:
  worker:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@$SHA_CO
      - run: git push origin HEAD:refs/heads/agent/issue-1
Y
pad "$L/good-app.yml" 169 "$L/w/app-ci.yml"; ok "deploy-lint: app-ci.yml 180 lines passes" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 0
pad "$L/good-app.yml" 170 "$L/w/app-ci.yml"; ok "deploy-lint: app-ci.yml 181 lines fails" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
awk '/^jobs:/ { print "  merge_group:\n    types:\n      - checks_requested" } { print }' "$L/good-app.yml" > "$L/w/app-ci.yml"; ok "deploy-lint: merge_group under on: in app-ci.yml passes" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 0
awk '/^jobs:/ { print "  merge_group:\n    types:\n      - checks_requested" } { print }' "$L/good-agent.yml" > "$L/a/agent-v2.yml"; ok "deploy-lint: merge_group under on: in non-CI workflow fails" "$(rc bash "$g/deploy-lint.sh" "$L/a/agent-v2.yml")" 1
{ cat "$L/good-app.yml"; echo "      - run: echo '[skip ci]'"; } > "$L/w/app-ci.yml"; ok "deploy-lint: [skip ci] fails" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
{ cat "$L/good-app.yml"; echo "      - run: echo '::add-mask::x'"; } > "$L/w/app-ci.yml"; ok "deploy-lint: add-mask fails" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
for ev in workflow_run workflow_dispatch workflow_call schedule pull_request_target; do
  { cat "$L/good-app.yml"; echo "  $ev:"; } > "$L/w/app-ci.yml"
  ok "deploy-lint: forbids $ev" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
done
{ cat "$L/good-app.yml"; echo "      - uses: actions/checkout@v4"; } > "$L/w/app-ci.yml"; ok "deploy-lint: unpinned tag uses fails" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
{ cat "$L/good-app.yml"; echo "      - uses: ./.github/actions/setup-r2"; } > "$L/w/app-ci.yml"; ok "deploy-lint: mutable ./ local action fails" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
{ cat "$L/good-app.yml"; echo "      - uses: ./.github/workflows/other.yml"; } > "$L/w/app-ci.yml"; ok "deploy-lint: reusable workflow call fails" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
{ cat "$L/good-app.yml"; printf '    permissions:\n      issues: write\n'; } > "$L/w/app-ci.yml"; ok "deploy-lint: issues: write permission fails (L-109)" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
{ cat "$L/good-app.yml"; printf '    permissions:\n      checks: write\n'; } > "$L/w/app-ci.yml"; ok "deploy-lint: checks: write permission fails (L-109)" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
{ cat "$L/good-app.yml"; printf '    permissions: write-all\n'; } > "$L/w/app-ci.yml"; ok "deploy-lint: permissions: write-all fails (L-109)" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
{ cat "$L/good-app.yml"; printf '    permissions: { contents: write }\n'; } > "$L/w/app-ci.yml"; ok "deploy-lint: flow-style permissions write fails (L-109)" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
{ cat "$L/good-app.yml"; printf '    permissions:\n      id-token: write\n'; } > "$L/w/app-ci.yml"; ok "deploy-lint: id-token: write in app-ci.yml fails" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
cp "$L/good-agent.yml" "$L/a/agent-v2.yml"; ok "deploy-lint: agent-v2 branch push passes" "$(rc bash "$g/deploy-lint.sh" "$L/a/agent-v2.yml")" 0
{ printf 'permissions:\n  contents: read\n  id-token: write\n'; cat "$L/good-agent.yml"; } > "$L/a/agent-v2.yml"; ok "deploy-lint: workflow-level id-token: write in agent-v2.yml fails" "$(rc bash "$g/deploy-lint.sh" "$L/a/agent-v2.yml")" 1
{ cat "$L/good-agent.yml"; printf '    permissions: { id-token: write }\n'; } > "$L/a/agent-v2.yml"; ok "deploy-lint: flow-style id-token: write in agent-v2.yml fails" "$(rc bash "$g/deploy-lint.sh" "$L/a/agent-v2.yml")" 1
{ cat "$L/good-agent.yml"; printf '  open-pr:\n    runs-on: ubuntu-latest\n    permissions:\n      id-token: write\n    steps:\n      - run: true\n'; } > "$L/a/agent-v2.yml"; ok "deploy-lint: job-level id-token: write on non-worker job fails" "$(rc bash "$g/deploy-lint.sh" "$L/a/agent-v2.yml")" 1
{ cat "$L/good-agent.yml"; printf '    permissions:\n      contents: read\n      id-token: write\n'; } > "$L/a/agent-v2.yml"; ok "deploy-lint: job-level id-token: write on agent-v2 worker passes" "$(rc bash "$g/deploy-lint.sh" "$L/a/agent-v2.yml")" 0
mkdir -p "$L/act/setup-r2" "$L/act/setup-opencode"
printf 'name: r2\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo "::add-mask::$token"\n' > "$L/act/setup-r2/action.yml"
ok "deploy-lint: add-mask in non-setup-opencode action fails" "$(rc bash "$g/deploy-lint.sh" "$L/act/setup-r2/action.yml")" 1
printf 'name: oc\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo "::add-mask::$ACCOUNT_ID"\n' > "$L/act/setup-opencode/action.yml"
ok "deploy-lint: arbitrary add-mask in setup-opencode fails" "$(rc bash "$g/deploy-lint.sh" "$L/act/setup-opencode/action.yml")" 1
printf 'name: oc\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: |\n        echo "::add-mask::$oidc"\n        echo "::add-mask::$token"\n' > "$L/act/setup-opencode/action.yml"
ok "deploy-lint: OIDC token add-mask in setup-opencode passes" "$(rc bash "$g/deploy-lint.sh" "$L/act/setup-opencode/action.yml")" 0
{ cat "$L/good-agent.yml"; echo "      - run: git push origin HEAD:main"; } > "$L/a/agent-v2.yml"; ok "deploy-lint: agent-v2 direct push to main fails" "$(rc bash "$g/deploy-lint.sh" "$L/a/agent-v2.yml")" 1
cp "$L/good-app.yml" "$L/x/unknown.yml"; ok "deploy-lint: unknown workflow name fails" "$(rc bash "$g/deploy-lint.sh" "$L/x/unknown.yml")" 1
ok "deploy-lint: actual repo app-ci.yml passes" "$(rc bash "$g/deploy-lint.sh" "$here/../.github/workflows/app-ci.yml")" 0
ok "deploy-lint: actual repo engine-build.yml passes" "$(rc bash "$g/deploy-lint.sh" "$here/../.github/workflows/engine-build.yml")" 0
ok "deploy-lint: actual repo setup-r2 action.yml passes" "$(rc bash "$g/deploy-lint.sh" "$here/../.github/actions/setup-r2/action.yml")" 0
ok "deploy-lint: actual repo setup-opencode action.yml passes" "$(rc bash "$g/deploy-lint.sh" "$here/../.github/actions/setup-opencode/action.yml")" 0
ok "deploy-lint: actual repo agent-v2.yml passes" "$(rc bash "$g/deploy-lint.sh" "$here/../.github/workflows/agent-v2.yml")" 0
ok "deploy-lint: actual repo pr-review.yml passes" "$(rc bash "$g/deploy-lint.sh" "$here/../.github/workflows/pr-review.yml")" 0
ok "deploy-lint: actual repo pm-triage.yml passes" "$(rc bash "$g/deploy-lint.sh" "$here/../.github/workflows/pm-triage.yml")" 0

# 2. scan.sh tests (vendor, cfhex, cfhost, python, mask, wranglergen, --redact)
mkdir -p "$T/app" "$T/app/src" "$T/lift/crates/ss-lift/tests" "$T/.github/workflows" "$T/tools" "$T/spec" "$T/pm-work"
v1=anthr; v2=opic
hx=0123456789abcdef; hx="$hx$hx"; hs="x.r2.cloudflare"; hs="${hs}storage.com"
printf 'by %s%s\n' "$v1" "$v2" > "$T/app/a.txt"; ( cd "$T" && ok "scan: vendor detected" "$(rc bash "$g/scan.sh" app/a.txt)" 1 )
printf 'run: python3 x.py\n' > "$T/app/b.txt"; ( cd "$T" && ok "scan: python in app detected" "$(rc bash "$g/scan.sh" app/b.txt)" 1 )
printf 'ok text\n' > "$T/app/d.txt"; ( cd "$T" && ok "scan: clean file passes" "$(rc bash "$g/scan.sh" app/d.txt)" 0 )
printf 'by %s%s\n' "$v1" "$v2" > "$T/app/r5.txt"; ( cd "$T" && ok "scan --redact: redacts vendor and passes" "$(rc bash "$g/scan.sh" --redact app/r5.txt)/$(grep -c "$v1$v2" app/r5.txt)" "0/0" )
printf 'const id = "%s";\n' "$hx" > "$T/app/src/x.ts"; ( cd "$T" && ok "scan: cfhex detected in app/src" "$(rc bash "$g/scan.sh" app/src/x.ts)" 1 )
printf 'let data = "%s";\n' "$hx" > "$T/lift/crates/ss-lift/tests/x.rs"; ( cd "$T" && ok "scan: cfhex allowed in crate tests/*.rs" "$(rc bash "$g/scan.sh" lift/crates/ss-lift/tests/x.rs)" 0 )
printf 'let _ = Command::new("python3");\n' > "$T/lift/crates/ss-lift/tests/py.rs"; ( cd "$T" && ok "scan: python allowed in crate verification tests/*.rs" "$(rc bash "$g/scan.sh" lift/crates/ss-lift/tests/py.rs)" 0 )
printf 'run: echo "::add-mask::a"\n' > "$T/.github/workflows/mk.yml"; ( cd "$T" && ok "scan: add-mask detected in workflows" "$(rc bash "$g/scan.sh" .github/workflows/mk.yml)" 1 )
mkdir -p "$T/.github/actions/setup-r2" "$T/.github/actions/setup-opencode"
printf 'run: echo "::add-mask::$token"\n' > "$T/.github/actions/setup-r2/action.yml"; ( cd "$T" && ok "scan: add-mask detected in non-setup-opencode action" "$(rc bash "$g/scan.sh" .github/actions/setup-r2/action.yml)" 1 )
printf '        echo "::add-mask::$ACCOUNT_ID"\n' > "$T/.github/actions/setup-opencode/action.yml"; ( cd "$T" && ok "scan: arbitrary add-mask detected in setup-opencode" "$(rc bash "$g/scan.sh" .github/actions/setup-opencode/action.yml)" 1 )
printf '        echo "::add-mask::$oidc"\n        echo "::add-mask::$token"\n' > "$T/.github/actions/setup-opencode/action.yml"; ( cd "$T" && ok "scan: OIDC token add-mask allowed in setup-opencode" "$(rc bash "$g/scan.sh" .github/actions/setup-opencode/action.yml)" 0 )
printf 'cat <<EOT > app/wrangler.jsonc\n' > "$T/tools/w.txt"; ( cd "$T" && ok "scan: wrangler write detected" "$(rc bash "$g/scan.sh" tools/w.txt)" 1 )
printf 'const t = readFileSync("app/wrangler.jsonc");\n' > "$T/tools/r.txt"; ( cd "$T" && ok "scan: wrangler read allowed" "$(rc bash "$g/scan.sh" tools/r.txt)" 0 )
# L-107 zero-copy rendering guard checks
printf 'const img = ctx.createImageData(10, 10);\n' > "$T/app/src/zc1.ts"; ( cd "$T" && ok "scan: L-107 createImageData blocked in app/src" "$(rc bash "$g/scan.sh" app/src/zc1.ts)" 1 )
printf 'const px = ctx.getImageData(0, 0, 10, 10);\n' > "$T/app/src/zc2.ts"; ( cd "$T" && ok "scan: L-107 getImageData blocked in app/src" "$(rc bash "$g/scan.sh" app/src/zc2.ts)" 1 )
printf 'ctx.putImageData(img, 0, 0);\n' > "$T/app/src/zc3.ts"; ( cd "$T" && ok "scan: L-107 putImageData blocked in app/src" "$(rc bash "$g/scan.sh" app/src/zc3.ts)" 1 )
printf 'const c = off.getContext("2d", { willReadFrequently: true });\n' > "$T/app/src/zc4.ts"; ( cd "$T" && ok "scan: L-107 willReadFrequently blocked in app/src" "$(rc bash "$g/scan.sh" app/src/zc4.ts)" 1 )
printf 'import { fle_b2d_flush } from "./b2d-skia.ts";\n' > "$T/app/src/zc5.ts"; ( cd "$T" && ok "scan: L-107 b2d-skia/fle_b2d_flush blocked in app/src" "$(rc bash "$g/scan.sh" app/src/zc5.ts)" 1 )
printf 'gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, heap, off);\n' > "$T/app/src/zc_ok.ts"; ( cd "$T" && ok "scan: L-107 zero-copy WebGL2 texSubImage2D passes" "$(rc bash "$g/scan.sh" app/src/zc_ok.ts)" 0 )
# L-104 Signature Studio naming normalization (flname) guard checks
mkdir -p "$T/app/src/ui" "$T/app/src/files" "$T/lift/harness" "$T/ci"
for bad_tok in \
  'fl-studio-web' \
  'fl-web-assets' \
  'fl-web-cache' \
  'fl-web-artifacts' \
  'FL Studio web' \
  'FL Studio asks: Open' \
  'seed.flpack' \
  'bundle/raw/fl-Oz/manifest.json' \
  'fl-engine-Oz' \
  '/fl/state' \
  'fle-out' \
  'fle-open-url: https://example.invalid' \
  'fle: restart-requested' \
  'data-fl-webview2' \
  'emscripten-fruity-v1' \
  'FL_ASSETS_DIR' \
  'FL_PERF_LOG' \
  'fleAudioSab' \
  'stop.lastFle' \
  'FruityEngine' \
  'fruity: == stop: exit code 1' \
  'fle_stop' \
  'FLE_VFS_SEED' \
  'fe-build' \
  'fe-wasmgen' \
  'fe-interp' \
  '--fle-args' \
  'rust-fe-build'
do
  printf 'const x = "%s";\n' "$bad_tok" > "$T/tools/bad-fl.mjs"
  ( cd "$T" && ok "scan: L-104 blocks legacy token ($bad_tok)" "$(rc bash "$g/scan.sh" tools/bad-fl.mjs)" 1 )
done
mkdir -p "$T/lift/runtime" "$T/lift/crates/fe-build/src" "$T/lift/plugins/fruity-balance"
for bad_path in lift/runtime/fle_new.c lift/harness/fruity_new.c lift/crates/fe-build/src/x.rs; do
  printf 'int ok = 1;\n' > "$T/$bad_path"
  ( cd "$T" && ok "scan: L-104 Phase B blocks legacy filename ($bad_path)" "$(rc bash "$g/scan.sh" "$bad_path")" 1 )
done
printf 'key\tguest\n' > "$T/lift/plugins/fruity-balance/plugin.tsv"
( cd "$T" && ok "scan: L-104 Phase B allows lift/plugins/fruity-*/ stock plugin dir" "$(rc bash "$g/scan.sh" lift/plugins/fruity-balance/plugin.tsv)" 0 )
printf '<title>FL Studio</title>\n' > "$T/app/index.html"
( cd "$T" && ok "scan: L-104 blocks FL Studio in app/index.html" "$(rc bash "$g/scan.sh" app/index.html)" 1 )
printf '<!doctype html><html><body><!-- note --></body></html>\n' > "$T/app/index.html"
( cd "$T" && ok "scan: L-106 htmlclean blocks HTML comment in app/index.html" "$(rc bash "$g/scan.sh" app/index.html)" 1 )
printf '<!doctype html><html><body><div id="x" hidden></div></body></html>\n' > "$T/app/index.html"
( cd "$T" && ok "scan: L-106 htmlclean blocks hidden attribute in app/index.html" "$(rc bash "$g/scan.sh" app/index.html)" 1 )
printf '<!doctype html><html><body><main><div id="desktop"></div></main></body></html>\n' > "$T/app/index.html"
( cd "$T" && ok "scan: L-106 htmlclean allows clean app/index.html" "$(rc bash "$g/scan.sh" app/index.html)" 0 )
( cd "$here/.." && ok "scan: actual repo app/index.html passes scan.sh" "$(rc bash "$g/scan.sh" app/index.html)" 0 )
printf 'const msg = "FL Studio";\n' > "$T/app/src/ui/x.ts"
( cd "$T" && ok "scan: L-104 blocks FL Studio in app/src/ui/*" "$(rc bash "$g/scan.sh" app/src/ui/x.ts)" 1 )
cat > "$T/lift/harness/guest_ok.c" <<'EOF'
#define FRUITY_PRODUCT_NAME "FL Studio"
const char *dll = "FLEngine_x64.dll";
const char *exe = "FL64.exe FL64 (scaled).exe FL.ico";
const char *fn = "CreateFruityInstance";
const char *cls = "TFruityLoopsMainForm";
const char *vfs = "C:\\Program Files\\Image-Line\\FL Studio 21\\Plugins\\Fruity\\Effects\\Fruity Balance\\Fruity Balance_x64.dll";
const char *reg = "HKCU\\Software\\Image-Line\\FL Studio 26\\MRU";
const char *mob = "FL Studio Mobile";
const char *flp = "song.flp";
const char *inst = "installers/flstudio_win64_26.1.7.5653.exe";
const char *url = "https://www.image-line.com/fl-studio/";
int is_main(const char *text) { return strstr(text, "FL Studio") != 0; }
EOF
( cd "$T" && ok "scan: L-104 allows all immutable guest-PE allowlist strings" "$(rc bash "$g/scan.sh" lift/harness/guest_ok.c)" 0 )
ok "app/wrangler.jsonc tracked and not ignored" "$(git -C "$here/.." ls-files --error-unmatch app/wrangler.jsonc >/dev/null 2>&1 && echo yes)" yes
ok "guard/ does not reference paths outside repo" "$(grep -nE '\$HOME|~/|systemctl|/\.local/|/\.config/|/tmp|TMPDIR|mktemp' "$g"/*.sh | wc -l)" 0
( cd "$here/.." && ok "ci/artifacts.lock clean under scan.sh" "$(bash guard/scan.sh ci/artifacts.lock 2>/dev/null | wc -l | tr -d ' ')" 0 )

# 3. flags.sh & judge.sh tests (including Harness V2 --diff-filter=AMD deletion guard, gating-test suppression block, mechanical accept capture)
R=$T/repo; mkdir -p "$R"; git -C "$R" init -q .
git -C "$R" config user.name test; git -C "$R" config user.email test@example.invalid; git -C "$R" config commit.gpgsign false; git -C "$R" config tag.gpgSign false
cm() { git -C "$R" add -A && git -C "$R" commit --no-gpg-sign -q --allow-empty -m "$1"; }
  mkdir -p "$R/lift/runtime" "$R/app/src/files" "$R/tools/e2e/scenarios/smoke"
  printf 'int x;\n' > "$R/lift/runtime/a.c"
  printf 'export const opfs = 1;\n' > "$R/app/src/files/explorer.ts"
  printf 'export default { name: "ok", expectFail: null };\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"
  cm base
  printf 'int x;\nchar *p = getenv("FOO");\n' > "$R/lift/runtime/a.c"; cm c-flag
  ( cd "$R" && ok "flags: new getenv detected" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )

  # Pure net-zero FLE_* -> SS_* getenv rename (including across file rename) passes; adding an extra getenv alongside a rename still fails
  rm -f "$R/lift/runtime/a.c"
  printf 'int x;\nchar *p = getenv("SS_FOO");\n' > "$R/lift/runtime/ss_a.c"; cm c-flag-rename
  ( cd "$R" && ok "flags: net-zero getenv rename across file rename passes" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 0 )
  printf 'int x;\nchar *p = getenv("SS_FOO");\nchar *q = getenv("SS_BAR");\n' > "$R/lift/runtime/ss_a.c"; cm c-flag-extra
  ( cd "$R" && ok "flags: net-new getenv alongside existing getenv detected" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )

  # Protected deletion detection (--diff-filter=AMD)
  git -C "$R" rm -q app/src/files/explorer.ts; cm c-del-opfs
  ( cd "$R" && ok "flags: deleting OPFS app/src/files/explorer.ts detected" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )
  git -C "$R" checkout -q HEAD~1 -- app/src/files/explorer.ts; cm c-restore-opfs

  printf 'accept: true\n' > "$T/task-ok.md"; printf 'accept: false\n' > "$T/task-ng.md"; printf 'note\n' > "$T/task-none.md"
  printf 'int y;\n' > "$R/lift/runtime/b.c"; cm c-clean; base=$(git -C "$R" rev-parse HEAD~1)
  ( cd "$R" && ok "judge: clean tree + passing accept passes" "$(rc bash "$g/judge.sh" "$base" "$T/task-ok.md")" 0 )
  ( cd "$R" && ok "judge: failing accept fails" "$(rc bash "$g/judge.sh" "$base" "$T/task-ng.md")" 1 )
  ( cd "$R" && ok "judge: JUDGE_SKIP_REBUILD=1 cannot bypass accept command (L-103/L-108)" "$(JUDGE_SKIP_REBUILD=1 rc bash "$g/judge.sh" "$base" "$T/task-ng.md")" 1 )
  ok "judge: zero JUDGE_SKIP_REBUILD references in guard/judge.sh" "$(grep -c 'JUDGE_SKIP_REBUILD' "$g/judge.sh")" 0
  printf 'accept: echo "hello accept" && echo "err line" >&2\n' > "$T/task-cap-ok.md"
  printf 'accept: echo "failing step"; exit 2\n' > "$T/task-cap-ng.md"
  ( cd "$R" && ok "judge: 3rd arg ACCEPT_LOG captures passing accept stdout/stderr + exit 0" "$(rc bash "$g/judge.sh" "$base" "$T/task-cap-ok.md" "$T/accept-ok.log")" 0 )
  ok "judge: passing ACCEPT_LOG contains command, output, and exit code 0" "$(grep -c '^accept_command: echo "hello accept"' "$T/accept-ok.log")/$(grep -c '^hello accept$' "$T/accept-ok.log")/$(grep -c '^err line$' "$T/accept-ok.log")/$(grep -c '^accept_exit_code: 0$' "$T/accept-ok.log")" "1/1/1/1"
  ( cd "$R" && ok "judge: 3rd arg ACCEPT_LOG captures failing accept exit code and fails" "$(rc bash "$g/judge.sh" "$base" "$T/task-cap-ng.md" "$T/accept-ng.log")" 1 )
  ok "judge: failing ACCEPT_LOG contains output and exit code 2" "$(grep -c '^failing step$' "$T/accept-ng.log")/$(grep -c '^accept_exit_code: 2$' "$T/accept-ng.log")" "1/1"
  ( cd "$R" && ok "judge: 3rd arg ACCEPT_LOG records skipped when task has no accept block" "$(rc bash "$g/judge.sh" "$base" "$T/task-none.md" "$T/accept-skip.log")" 0 )
  ok "judge: skipped ACCEPT_LOG contains none + skipped" "$(grep -c '^accept_command: (none)$' "$T/accept-skip.log")/$(grep -c '^accept_exit_code: skipped$' "$T/accept-skip.log")" "1/1"
  printf 'x\n' > "$R/untracked.txt"; ( cd "$R" && ok "judge: dirty tree fails" "$(rc bash "$g/judge.sh" "$base" "$T/task-ok.md")" 1 ); rm -f "$R/untracked.txt"
  ( cd "$R" && ok "judge: unreadable base ref fails" "$(rc bash "$g/judge.sh" no-such-ref "$T/task-ok.md")" 1 )

  # Block expectFail tampering in gating smoke/regression
  printf 'export default { name: "ok", expectFail: "#9999" };\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-suppress
  ( cd "$R" && ok "judge: adding expectFail in smoke/ blocked" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )

  # Skip-ci marker in commit message blocked
  printf 'int z;\n' > "$R/lift/runtime/z.c"; cm "title [skip ci]"
  ( cd "$R" && ok "judge: [skip ci] in commit message blocked" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-none.md")" 1 )

  # boot.json failure telemetry report
  rt=$T/rt; mkdir -p "$rt"
  cat > "$T/task-b1.md" <<'EOF'
accept: echo '{"state":"running","error":null,"standIn":false,"elapsedMs":1234}' > "$RUNNER_TEMP/boot.json"; false
EOF
  ( cd "$R" && RUNNER_TEMP="$rt" bash "$g/judge.sh" HEAD "$T/task-b1.md" > "$T/bj.out" 2>&1; echo "$?" > "$T/bj.rc" )
  ok "judge: boot.json failure outputs diagnostic line" "$(tail -n 2 "$T/bj.out" | head -n 1)" 'judge: 起動確認の結果: {"state":"running","error":null,"standIn":false,"elapsedMs":1234}'
  ok "judge: boot.json failure exits 1" "$(cat "$T/bj.rc")" 1

  cat > "$T/task-b2.md" <<'EOF'
accept: echo '{"state":"exited","error":"state exited before the first idle","standIn":false,"elapsedMs":850,"engineLog30":["l1","l2","l3","l4","l5","l6","l7","l8","l9","l10","l11","[err] vfs-seed: more than 1024 seed files"]}' > "$RUNNER_TEMP/boot.json"; false
EOF
  ( cd "$R" && RUNNER_TEMP="$rt" bash "$g/judge.sh" HEAD "$T/task-b2.md" > "$T/bj2.out" 2>&1; echo "$?" > "$T/bj2.rc" )
  ok "judge: boot.json non-idle failure includes last 10 lines of engineLog30" \
    "$(tail -n 2 "$T/bj2.out" | head -n 1)" \
    'judge: 起動確認の結果: {"state":"exited","error":"state exited before the first idle","standIn":false,"elapsedMs":850,"engineLog30":["l3","l4","l5","l6","l7","l8","l9","l10","l11","[err] vfs-seed: more than 1024 seed files"]}'
  cat > "$T/task-b3.md" <<'EOF'
accept: echo '{"state":"engine-idle","error":null,"standIn":false,"elapsedMs":18000,"engineLog30":["ok1","ok2"]}' > "$RUNNER_TEMP/boot.json"; false
EOF
  ( cd "$R" && RUNNER_TEMP="$rt" bash "$g/judge.sh" HEAD "$T/task-b3.md" > "$T/bj3.out" 2>&1 )
  ok "judge: boot.json engine-idle failure omits engineLog30" \
    "$(tail -n 2 "$T/bj3.out" | head -n 1)" \
    'judge: 起動確認の結果: {"state":"engine-idle","error":null,"standIn":false,"elapsedMs":18000}'

  # Harness change runs BASE spec without recursion
  fp=$T/fake; mkdir -p "$fp"
  cat > "$fp/fake-spec.sh" <<'FAKE'
#!/usr/bin/env bash
n=$(basename "$0")
echo "$n" >> "$FAKE_T/spec-runs.log"
if [ -n "${FAKE_NEST:-}" ] && [ -z "${FAKE_DONE:-}" ] && [ "$n" = guard.test.sh ]; then FAKE_DONE=1 bash "$FAKE_G/judge.sh" "$FAKE_BASE" "$FAKE_T/task-ok.md" >/dev/null 2>&1; fi
exit "$(cat "$FAKE_T/rc-$n")"
FAKE
  H=$T/harness; mkdir -p "$H/spec" "$H/tools"
  cp "$fp/fake-spec.sh" "$H/spec/guard.test.sh"; cp "$fp/fake-spec.sh" "$H/spec/workflow.test.sh"
  printf '1\n' > "$H/tools/x.mjs"; git -C "$H" init -q && git -C "$H" config user.name test && git -C "$H" config user.email test@example.invalid && git -C "$H" config commit.gpgsign false && git -C "$H" config tag.gpgSign false && git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m base
  HB=$(git -C "$H" rev-parse HEAD)
  printf '2\n' > "$H/tools/x.mjs"; git -C "$H" commit --no-gpg-sign -qam s1
  printf '0\n' > "$T/rc-guard.test.sh"; printf '0\n' > "$T/rc-workflow.test.sh"
  rm -f "$T/spec-runs.log"
  ( cd "$H" && FAKE_NEST=1 FAKE_T="$T" FAKE_G="$g" FAKE_BASE="$HB" bash "$g/judge.sh" "$HB" "$T/task-ok.md" >/dev/null 2>&1; echo "$?" > "$T/jrc" )
  ok "judge: harness edit runs spec/guard.test.sh & spec/workflow.test.sh once without recursion" "$(cat "$T/jrc")/$(wc -l < "$T/spec-runs.log" | tr -d ' ')" "0/2"

  # NUL-delimited (-z) git diff --name-only handles non-ASCII / quoted paths in scan.sh & harness detection
  printf 'export const v = "%s%s";\n' "$v1" "$v2" > "$H/tools/テスト \"q\".mjs"
  git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m "add quoted utf8 path with violation"
  ( cd "$H" && ok "judge: -z detects scan violation in non-ASCII quoted path" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  printf 'export const ok = 1;\n' > "$H/tools/テスト \"q\".mjs"
  git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m "clean quoted utf8 path"
  rm -f "$T/spec-runs.log"
  ( cd "$H" && FAKE_T="$T" bash "$g/judge.sh" HEAD~1 "$T/task-ok.md" >/dev/null 2>&1; echo "$?" > "$T/jrc2" )
  ok "judge: -z triggers harness spec on non-ASCII quoted path" "$(cat "$T/jrc2")/$(wc -l < "$T/spec-runs.log" | tr -d ' ')" "0/2"

  printf '#!/usr/bin/env bash\nexit 0\n' > "$H/spec/guard.test.sh"
  git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m "tamper spec"
  ( cd "$H" && ok "judge: rejects tampered spec/guard.test.sh from external tree" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  ok "judge: invokes place-plugin-dlls.mjs from trusted \$root with --root" "$(grep -cF 'node "$root/tools/place-plugin-dlls.mjs" --root "$cwd_real"' "$g/judge.sh")" 1

  # Static/policy gates run BEFORE accept; post-accept blocks HEAD/tree/ACCEPT_LOG tampering
  rm -f "$T/accept-ran.flag"
  printf 'accept: touch "%s/accept-ran.flag"\n' "$T" > "$T/task-touch.md"
  printf 'export const leak = "%s%s";\n' "$v1" "$v2" > "$R/lift/runtime/leak.c"; cm c-scan-before-accept
  ( cd "$R" && ok "judge: scan.sh fails before accept runs" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-touch.md")/$([ -e "$T/accept-ran.flag" ] && echo ran || echo skipped)" "1/skipped" )
  git -C "$R" rm -q lift/runtime/leak.c; cm c-rm-leak

  printf 'accept: echo hacked >> lift/runtime/b.c\n' > "$T/task-dirty-tracked.md"
  ( cd "$R" && ok "judge: blocks accept dirtying tracked file" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-dirty-tracked.md")" 1 )
  git -C "$R" checkout -- lift/runtime/b.c

  printf 'accept: git commit --no-gpg-sign --allow-empty -q -m sneaky\n' > "$T/task-rewrite-head.md"
  ( cd "$R" && ok "judge: blocks accept advancing HEAD" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-rewrite-head.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1

  printf 'accept: printf "accept_command: forged\\n---\\nfake\\n---\\naccept_exit_code: 0\\n" > "%s/forged.log"; echo real-out\n' "$T" > "$T/task-forge-log.md"
  ( cd "$R" && ok "judge: writes ACCEPT_LOG after accept exits" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-forge-log.md" "$T/forged.log")" 0 )
  ok "judge: ACCEPT_LOG preserves real command/output" "$(grep -c '^accept_command: printf ' "$T/forged.log")/$(grep -c '^real-out$' "$T/forged.log")/$(grep -c '^accept_command: forged$' "$T/forged.log")" "1/1/0"

  # --no-renames, external-tree guard tamper, and .git filter/replace/grafts fail closed
  printf 'int r1=1;\nint r2=2;\nint r3=3;\nint r4=4;\nint r5=5;\n' > "$R/lift/runtime/ren_a.c"; cm c-ren-base
  git -C "$R" mv -q lift/runtime/ren_a.c lift/runtime/ren_b.c
  printf 'const char *v = "%s%s";\n' "$v1" "$v2" >> "$R/lift/runtime/ren_b.c"; cm c-ren-edit
  ( cd "$R" && ok "judge: --no-renames catches renamed+edited leak" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~2

  mkdir -p "$H/guard"; printf '#!/usr/bin/env bash\nexit 0\n' > "$H/guard/scan.sh"
  git -C "$H" checkout -q HEAD~1 -- spec/guard.test.sh && git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m "tamper guard"
  ( cd "$H" && ok "judge: rejects tampered guard/scan.sh from external tree" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )

  rm -f "$T/filter-ran.flag"; printf '* filter=pwn\n' > "$R/.git/info/attributes"
  git -C "$R" config filter.pwn.clean "touch $T/filter-ran.flag; cat"
  ( cd "$R" && ok "judge: blocks .git/config filter.* before git status" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")/$([ -e "$T/filter-ran.flag" ] && echo ran || echo blocked)" "1/blocked" )
  git -C "$R" config --unset filter.pwn.clean && rm -f "$R/.git/info/attributes"
  mkdir -p "$R/.git/refs/replace" && ( cd "$R" && ok "judge: blocks .git/refs/replace" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 ); rm -rf "$R/.git/refs/replace"
  : > "$R/.git/info/grafts" && ( cd "$R" && ok "judge: blocks .git/info/grafts" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 ); rm -f "$R/.git/info/grafts"

  # Wave 14: guard/judge.sh runs cargo test -p ss-build on ss-build, plugins, seeds, inputs/plugin-*, and tools/plugin-layout/ changes (A/M/D), before accept
  S=$T/ssbuild; mkdir -p "$S/lift/crates/ss-build/src" "$S/lift/plugins/demo" "$S/lift/harness/seeds" "$S/lift/runtime" "$S/inputs" "$S/tools/plugin-layout" "$T/cargo-stub"
  cat > "$T/cargo-stub/cargo" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$T/cargo-calls.log"
exit "\$(cat "$T/cargo.rc")"
EOF
  chmod +x "$T/cargo-stub/cargo"
  git -C "$S" init -q .
  git -C "$S" config user.name test; git -C "$S" config user.email test@example.invalid; git -C "$S" config commit.gpgsign false; git -C "$S" config tag.gpgSign false
  printf '[workspace]\n' > "$S/lift/Cargo.toml"
  printf 'int u = 0;\n' > "$S/lift/runtime/unrelated.c"
  printf 'fn a() {}\n' > "$S/lift/crates/ss-build/src/lib.rs"
  printf 'key\tguest\trole\n' > "$S/lift/plugins/demo/plugin.tsv"
  printf 'guest\thost\tsha256\n' > "$S/lift/harness/seeds/vfs-seed-idle1.tsv"
  printf 'guest\tclass\n' > "$S/inputs/plugin-classes.tsv"
  printf 'export const x = 1;\n' > "$S/tools/plugin-layout/wave2-plugins.mjs"
  git -C "$S" add -A && git -C "$S" commit --no-gpg-sign -q -m base
  printf '0\n' > "$T/cargo.rc"

  # Unrelated path must NOT invoke cargo test -p ss-build
  printf 'int u = 1;\n' > "$S/lift/runtime/unrelated.c"
  git -C "$S" add -A && git -C "$S" commit --no-gpg-sign -q -m unrelated
  rm -f "$T/cargo-calls.log"
  ( cd "$S" && export ACCEPT_PATH="$T/cargo-stub:$PATH" && ok "judge: unrelated path skips cargo test -p ss-build" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")/$([ -f "$T/cargo-calls.log" ] && wc -l < "$T/cargo-calls.log" | tr -d ' ' || echo 0)" "0/0" )

  # Every matched prefix triggers cargo test --locked --manifest-path lift/Cargo.toml -p ss-build
  for matched in \
    lift/crates/ss-build/src/lib.rs \
    lift/plugins/demo/plugin.tsv \
    lift/harness/seeds/vfs-seed-idle1.tsv \
    inputs/plugin-classes.tsv \
    tools/plugin-layout/wave2-plugins.mjs
  do
    printf '# edit\n' >> "$S/$matched"
    git -C "$S" add -A && git -C "$S" commit --no-gpg-sign -q -m "edit $matched"
    rm -f "$T/cargo-calls.log"
    ( cd "$S" && export ACCEPT_PATH="$T/cargo-stub:$PATH" && ok "judge: $matched triggers cargo test -p ss-build" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")/$(grep -cxF 'test --locked --manifest-path lift/Cargo.toml -p ss-build' "$T/cargo-calls.log" 2>/dev/null || echo 0)" "0/1" )
  done

  # Deletion (D in --diff-filter=AMD) of a matched path also triggers cargo test -p ss-build
  git -C "$S" rm -q lift/plugins/demo/plugin.tsv && git -C "$S" commit --no-gpg-sign -q -m "delete plugin.tsv"
  rm -f "$T/cargo-calls.log"
  ( cd "$S" && export ACCEPT_PATH="$T/cargo-stub:$PATH" && ok "judge: deleting lift/plugins/* triggers cargo test -p ss-build" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")/$(grep -cxF 'test --locked --manifest-path lift/Cargo.toml -p ss-build' "$T/cargo-calls.log" 2>/dev/null || echo 0)" "0/1" )

  # Failing cargo test -p ss-build fails judge BEFORE accept runs
  printf '1\n' > "$T/cargo.rc"
  rm -f "$T/cargo-calls.log" "$T/ssbuild-accept.flag"
  printf 'accept: touch "%s/ssbuild-accept.flag"\n' "$T" > "$T/task-ssbuild-accept.md"
  ( cd "$S" && export ACCEPT_PATH="$T/cargo-stub:$PATH" && ok "judge: failing cargo test -p ss-build fails before accept" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ssbuild-accept.md")/$(grep -cxF 'test --locked --manifest-path lift/Cargo.toml -p ss-build' "$T/cargo-calls.log" 2>/dev/null || echo 0)/$([ -e "$T/ssbuild-accept.flag" ] && echo ran || echo skipped)" "1/1/skipped" )

  # Wave 16: guard/judge.sh runs cargo fmt --check on lift/Cargo.toml and lift/crates/ss-interp/Cargo.toml for ^lift/.*\.rs$ edits before accept
  F=$T/rustfmt; mkdir -p "$F/lift/crates/ss-wasmgen/src" "$F/lift/crates/ss-interp/src" "$F/lift/runtime"
  git -C "$F" init -q .
  git -C "$F" config user.name test; git -C "$F" config user.email test@example.invalid; git -C "$F" config commit.gpgsign false; git -C "$F" config tag.gpgSign false
  printf '[workspace]\n' > "$F/lift/Cargo.toml"
  printf '[package]\nname = "ss-interp"\n' > "$F/lift/crates/ss-interp/Cargo.toml"
  printf 'fn main() {}\n' > "$F/lift/crates/ss-wasmgen/src/lib.rs"
  printf 'int c = 0;\n' > "$F/lift/runtime/a.c"
  git -C "$F" add -A && git -C "$F" commit --no-gpg-sign -q -m base
  printf '0\n' > "$T/cargo.rc"

  # Non-.rs edit skips cargo fmt --check
  printf 'int c = 1;\n' > "$F/lift/runtime/a.c"
  git -C "$F" add -A && git -C "$F" commit --no-gpg-sign -q -m "edit c file"
  rm -f "$T/cargo-calls.log"
  ( cd "$F" && export ACCEPT_PATH="$T/cargo-stub:$PATH" && ok "judge: non-.rs edit skips cargo fmt --check" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")/$([ -f "$T/cargo-calls.log" ] && wc -l < "$T/cargo-calls.log" | tr -d ' ' || echo 0)" "0/0" )

  # lift/**/*.rs edit runs BOTH cargo fmt --check invocations when ss-interp/Cargo.toml exists
  printf '// fmt edit\n' >> "$F/lift/crates/ss-wasmgen/src/lib.rs"
  git -C "$F" add -A && git -C "$F" commit --no-gpg-sign -q -m "edit rs file"
  rm -f "$T/cargo-calls.log"
  ( cd "$F" && export ACCEPT_PATH="$T/cargo-stub:$PATH" && ok "judge: lift/**/*.rs triggers both cargo fmt --check invocations" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")/$(grep -cxF 'fmt --manifest-path lift/Cargo.toml --all -- --check' "$T/cargo-calls.log" 2>/dev/null || echo 0)/$(grep -cxF 'fmt --manifest-path lift/crates/ss-interp/Cargo.toml -- --check' "$T/cargo-calls.log" 2>/dev/null || echo 0)" "0/1/1" )

  # Failing cargo fmt --check fails judge BEFORE accept runs
  printf '1\n' > "$T/cargo.rc"
  rm -f "$T/cargo-calls.log" "$T/fmt-accept.flag"
  printf 'accept: touch "%s/fmt-accept.flag"\n' "$T" > "$T/task-fmt-accept.md"
  ( cd "$F" && export ACCEPT_PATH="$T/cargo-stub:$PATH" && ok "judge: failing cargo fmt --check fails before accept" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-fmt-accept.md")/$(grep -cxF 'fmt --manifest-path lift/Cargo.toml --all -- --check' "$T/cargo-calls.log" 2>/dev/null || echo 0)/$([ -e "$T/fmt-accept.flag" ] && echo ran || echo skipped)" "1/1/skipped" )

[ -e "$T/failed" ] && fail=1
exit $fail
