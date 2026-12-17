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
printf 'name: oc\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: |\n        echo "::add-mask::$oidc"\n        echo "::add-mask::$token"\n        echo "::add-mask::$mask_val"\n' > "$L/act/setup-opencode/action.yml"
ok "deploy-lint: OIDC/BWS token add-mask in setup-opencode passes" "$(rc bash "$g/deploy-lint.sh" "$L/act/setup-opencode/action.yml")" 0
printf 'name: r2\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo "::add-mask::$mask_val"\n' > "$L/act/setup-r2/action.yml"
ok "deploy-lint: mask_val add-mask in non-setup-opencode action fails" "$(rc bash "$g/deploy-lint.sh" "$L/act/setup-r2/action.yml")" 1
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
printf '        echo "::add-mask::$oidc"\n        echo "::add-mask::$token"\n        echo "::add-mask::$mask_val"\n' > "$T/.github/actions/setup-opencode/action.yml"; ( cd "$T" && ok "scan: OIDC/BWS token add-mask allowed in setup-opencode" "$(rc bash "$g/scan.sh" .github/actions/setup-opencode/action.yml)" 0 )
printf 'run: echo "::add-mask::$mask_val"\n' > "$T/.github/actions/setup-r2/action.yml"; ( cd "$T" && ok "scan: mask_val add-mask detected in non-setup-opencode action" "$(rc bash "$g/scan.sh" .github/actions/setup-r2/action.yml)" 1 )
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

  # lift/**/*.rs edit runs BOTH cargo fmt --check invocations when ss-interp/Cargo.toml exists, and lift/crates/ss-wasmgen/ triggers cargo test -p ss-wasmgen (TST-02)
  printf '// fmt edit\n' >> "$F/lift/crates/ss-wasmgen/src/lib.rs"
  git -C "$F" add -A && git -C "$F" commit --no-gpg-sign -q -m "edit rs file"
  rm -f "$T/cargo-calls.log"
  ( cd "$F" && export ACCEPT_PATH="$T/cargo-stub:$PATH" && ok "judge: lift/**/*.rs triggers both cargo fmt --check invocations" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")/$(grep -cxF 'fmt --manifest-path lift/Cargo.toml --all -- --check' "$T/cargo-calls.log" 2>/dev/null || echo 0)/$(grep -cxF 'fmt --manifest-path lift/crates/ss-interp/Cargo.toml -- --check' "$T/cargo-calls.log" 2>/dev/null || echo 0)" "0/1/1" )
  ok "judge (TST-02): lift/crates/ss-wasmgen/ edit triggers cargo test -p ss-wasmgen" "$(grep -cxF 'test --locked --manifest-path lift/Cargo.toml -p ss-wasmgen' "$T/cargo-calls.log" 2>/dev/null || echo 0)" "1"

  # Non-wasmgen .rs edit runs cargo fmt --check without running cargo test -p ss-wasmgen
  printf 'pub fn interp() {}\n' > "$F/lift/crates/ss-interp/src/lib.rs"
  git -C "$F" add -A && git -C "$F" commit --no-gpg-sign -q -m "edit ss-interp rs"
  rm -f "$T/cargo-calls.log"
  ( cd "$F" && export ACCEPT_PATH="$T/cargo-stub:$PATH" && ok "judge (TST-02): non-wasmgen .rs edit skips cargo test -p ss-wasmgen" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")/$(grep -cxF 'test --locked --manifest-path lift/Cargo.toml -p ss-wasmgen' "$T/cargo-calls.log" 2>/dev/null || true)" "0/0" )

  # Failing cargo test -p ss-wasmgen fails judge BEFORE accept runs (when fmt succeeds)
  cat > "$T/cargo-stub/cargo" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$T/cargo-calls.log"
if [ "\$1" = "test" ] && printf '%s\n' "\$*" | grep -qF -- '-p ss-wasmgen'; then exit 1; fi
exit 0
EOF
  chmod +x "$T/cargo-stub/cargo"
  printf '// wasmgen test fail\n' >> "$F/lift/crates/ss-wasmgen/src/lib.rs"
  git -C "$F" add -A && git -C "$F" commit --no-gpg-sign -q -m "edit wasmgen test fail"
  rm -f "$T/cargo-calls.log" "$T/wasmgen-accept.flag"
  printf 'accept: touch "%s/wasmgen-accept.flag"\n' "$T" > "$T/task-wasmgen-accept.md"
  ( cd "$F" && export ACCEPT_PATH="$T/cargo-stub:$PATH" && ok "judge (TST-02): failing cargo test -p ss-wasmgen fails before accept" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-wasmgen-accept.md")/$(grep -cxF 'test --locked --manifest-path lift/Cargo.toml -p ss-wasmgen' "$T/cargo-calls.log" 2>/dev/null || echo 0)/$([ -e "$T/wasmgen-accept.flag" ] && echo ran || echo skipped)" "1/1/skipped" )
  cat > "$T/cargo-stub/cargo" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$T/cargo-calls.log"
exit "\$(cat "$T/cargo.rc")"
EOF
  chmod +x "$T/cargo-stub/cargo"

  # Failing cargo fmt --check fails judge BEFORE accept runs
  printf '1\n' > "$T/cargo.rc"
  rm -f "$T/cargo-calls.log" "$T/fmt-accept.flag"
  printf 'accept: touch "%s/fmt-accept.flag"\n' "$T" > "$T/task-fmt-accept.md"
  ( cd "$F" && export ACCEPT_PATH="$T/cargo-stub:$PATH" && ok "judge: failing cargo fmt --check fails before accept" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-fmt-accept.md")/$(grep -cxF 'fmt --manifest-path lift/Cargo.toml --all -- --check' "$T/cargo-calls.log" 2>/dev/null || echo 0)/$([ -e "$T/fmt-accept.flag" ] && echo ran || echo skipped)" "1/1/skipped" )

  # Wave 35a (C-03, C-05, C-09, C-12, C-13): guard hardening
  ( cd "$here/.." && ok "deploy-lint (C-09): default no-arg scan across all workflows & actions passes" "$(rc bash "$g/deploy-lint.sh")" 0 )
  for bad_ev in repository_dispatch release; do
    awk -v ev="$bad_ev" '/^jobs:/ { print "  " ev ":" } { print }' "$L/good-app.yml" > "$L/w/app-ci.yml"
    ok "deploy-lint (C-12): non-allowlisted event $bad_ev fails" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
  done
  cat > "$L/w/app-ci.yml" <<Y
name: app-ci
on: [push, release]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@$SHA_CO
      - run: npm ci
Y
  ok "deploy-lint (C-12): flow-style on: [push, release] fails" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
  cat > "$L/w/app-ci.yml" <<Y
name: app-ci
on:
    push:
    "release":
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@$SHA_CO
      - run: npm ci
Y
  ok "deploy-lint (C-12): 4-space indented and quoted on: event key fails" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
  cat > "$L/w/app-ci.yml" <<Y
name: app-ci
on:
  - push
  - release
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@$SHA_CO
      - run: npm ci
Y
  ok "deploy-lint (C-12): sequence-style on: - release fails" "$(rc bash "$g/deploy-lint.sh" "$L/w/app-ci.yml")" 1
  for bad_push in \
    "git push origin HEAD:refs/heads/main" \
    "git push origin refs/heads/main" \
    "git push origin +HEAD:refs/heads/main" \
    "git push --force origin HEAD:refs/heads/main"
  do
    { cat "$L/good-agent.yml"; echo "      - run: $bad_push"; } > "$L/a/agent-v2.yml"
    ok "deploy-lint (C-12): agent-v2 forbids '$bad_push'" "$(rc bash "$g/deploy-lint.sh" "$L/a/agent-v2.yml")" 1
  done

  # C-12: scan.sh fails closed (exit 2) when BASE git diff fails
  ( cd "$R" && ok "scan (C-12): invalid BASE ref exits 2 instead of silently passing" "$(BASE=nonexistent-ref-xyz rc bash "$g/scan.sh")" 2 )

  # C-12 + C-03: flags.sh blocks delete-offset bypasses and locked gating deletions
  mkdir -p "$R/app/src" "$R/tools/e2e/lib" "$R/tools/ab" "$R/spec"
  printf 'char *a = getenv("SS_OLD_ONE");\n#ifdef OLD_CPP_FLAG\nint k = 1;\n#endif\n' > "$R/lift/runtime/offset.c"
  printf 'export const v = process.env.OLD_NODE_FLAG;\n' > "$R/app/src/offset.ts"
  printf 'export const plan = 1;\n' > "$R/tools/e2e/lib/plan.mjs"
  printf 'export const gates = 1;\n' > "$R/tools/ab/gates.mjs"
  printf 'export const pg = 1;\n' > "$R/spec/perf-gate.test.mjs"
  cm c-w35-base
  printf 'char *a = getenv("SS_NEW_BYPASS");\n#ifdef OLD_CPP_FLAG\nint k = 1;\n#endif\n' > "$R/lift/runtime/offset.c"; cm c-w35-getenv-offset
  ( cd "$R" && ok "flags (C-12): delete-offset getenv bypass blocked" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'char *a = getenv("SS_OLD_ONE");\n#ifdef NEW_CPP_BYPASS\nint k = 1;\n#endif\n' > "$R/lift/runtime/offset.c"; cm c-w35-cpp-offset
  ( cd "$R" && ok "flags (C-12): delete-offset #ifdef bypass blocked" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export const v = process.env.NEW_NODE_BYPASS;\n' > "$R/app/src/offset.ts"; cm c-w35-env-offset
  ( cd "$R" && ok "flags (C-12): delete-offset process.env bypass blocked" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export const v = process.env.OLD_NODE_FLAG;\nlet i = 0;\n++i; const bypass = process.env.NEW_FLAG;\n' > "$R/app/src/offset.ts"; cm c-w35-plusplus
  ( cd "$R" && ok "flags (C-12): added line beginning with '++' ('+++i;') is NOT dropped" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export const v = process.env.OLD_NODE_FLAG;\nexport const b = process.env["NEW_BRACKET_FLAG"];\n' > "$R/app/src/offset.ts"; cm c-w35-bracket
  ( cd "$R" && ok "flags (C-12): process.env bracket access detected" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export const v = process.env.OLD_NODE_FLAG;\nexport const m = import.meta.env.NEW_META_FLAG;\n' > "$R/app/src/offset.ts"; cm c-w35-import-meta
  ( cd "$R" && ok "flags (C-12): import.meta.env access detected" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'char *a = getenv("SS_OLD_ONE");\n#ifdef OLD_CPP_FLAG\nint k = 1;\n#elif NEW_ELIF_FLAG\nint k = 2;\n#endif\n' > "$R/lift/runtime/offset.c"; cm c-w35-elif
  ( cd "$R" && ok "flags (C-12): #elif flag detected" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )
  git -C "$R" reset --hard -q HEAD~1
  git -C "$R" rm -q tools/e2e/lib/plan.mjs; cm c-w35-del-plan
  ( cd "$R" && ok "flags (C-03): deleting tools/e2e/lib/plan.mjs detected" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )
  git -C "$R" reset --hard -q HEAD~1
  git -C "$R" rm -q tools/ab/gates.mjs; cm c-w35-del-ab
  ( cd "$R" && ok "flags (C-03): deleting tools/ab/gates.mjs detected" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )
  git -C "$R" reset --hard -q HEAD~1
  git -C "$R" rm -q spec/perf-gate.test.mjs; cm c-w35-del-pgspec
  ( cd "$R" && ok "flags (C-03): deleting spec/perf-gate.test.mjs detected" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )
  git -C "$R" reset --hard -q HEAD~1
  mkdir -p "$R/tools/e2e/test" "$R/tools/plugin-run"
  printf 'export const sc = 1;\n' > "$R/tools/e2e/lib/scenario.mjs"
  printf 'export const r = 1;\n' > "$R/tools/e2e/run.mjs"
  printf 'export const t = 1;\n' > "$R/tools/e2e/test/scenario.test.mjs"
  printf 'export const pr = 1;\n' > "$R/tools/plugin-run/run.mjs"
  printf 'export const prs = 1;\n' > "$R/spec/plugin-run.test.mjs"
  cm c-w35-add-c03-extra
  for pf in tools/e2e/lib/scenario.mjs tools/e2e/run.mjs tools/e2e/test/scenario.test.mjs tools/plugin-run/run.mjs spec/plugin-run.test.mjs; do
    git -C "$R" rm -q "$pf"; cm "c-w35-del-$pf"
    ( cd "$R" && ok "flags (C-03): deleting $pf detected" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )
    git -C "$R" reset --hard -q HEAD~1
  done

  # C-12: judge.sh expectFail parser blocks multiline / quoted / null|| bypasses while allowing shrinking, comments, and null (run with JUDGE_IN_SPEC=1 to test C-12 parser independently of C-03 external-tree lock tested below)
  printf 'export default { name: "ok", expectFail: null };\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-reset-opfs
  printf 'export default {\n  name: "ok",\n  expectFail\n  : "#9999",\n};\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-ml1
  ( cd "$R" && ok "judge (C-12): multiline expectFail\\n: '#9999' blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default {\n  name: "ok",\n  expectFail:\n    "#9999",\n};\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-ml2
  ( cd "$R" && ok "judge (C-12): multiline expectFail:\\n'#9999' blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default {\n  name: "ok",\n  "expectFail": "#9999",\n};\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-ml3
  ( cd "$R" && ok "judge (C-12): quoted 'expectFail': '#9999' blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default {\n  name: "ok",\n  expectFail: null || "#9999",\n};\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-ml4
  ( cd "$R" && ok "judge (C-12): expectFail: null || '#9999' blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'const sep = /\\//; export default { name: "ok", expectFail: ["#9999"] };\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-regex-bypass
  ( cd "$R" && ok "judge (C-12): regex /\\// on same line cannot hide expectFail" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default { name: "ok", ["expect" + "Fail"]: "#9999" };\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-concat-bypass
  ( cd "$R" && ok "judge (C-12): concatenated key ['expect' + 'Fail'] blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default { name: "ok", expect\\u0046ail: ["#9999"] };\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-unicode-bypass
  ( cd "$R" && ok "judge (C-12): unicode escape expect\\u0046ail blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default { name: "ok", "expect\\x46ail": ["#9999"] };\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-hex-bypass
  ( cd "$R" && ok "judge (C-12): hex escape 'expect\\x46ail' blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default { name: "ok", '\''expect\\Fail'\'': '\''new'\'' };\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-id-esc-fail
  ( cd "$R" && ok "judge (C-12): JS identity escape 'expect\\Fail': 'new' blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default { name: "ok", "expect\\Stop": "#1395" };\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-id-esc-stop
  ( cd "$R" && ok "judge (C-12): JS identity escape \"expect\\Stop\": '#1395' blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default { name: "ok", [`expect${\x27Fail\x27}`]: ["#9999"] };\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-tpl-key
  ( cd "$R" && ok "judge (C-12): template computed key [\`expect\${'Fail'}\`] blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default { name: "ok", [["expect", "Fail"].join("")]: ["#9999"] };\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-join-key
  ( cd "$R" && ok "judge (C-12): array join computed key [['expect','Fail'].join('')] blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'const s = { name: "ok" }; s.expectFail = ["#9999"]; export default s;\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-prop-assign
  ( cd "$R" && ok "judge (C-12): non-object-key s.expectFail = ['#9999'] blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default {\n  name: "ok",\n  expectFail: [\n    "#1529",\n    "#1600",\n  ],\n};\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-ml-base
  printf 'export default {\n  name: "ok",\n  expectFail: [\n    "#9999",\n    "#1600",\n  ],\n};\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-ml-swap
  ( cd "$R" && ok "judge (C-12): value-only edit inside multi-line expectFail array blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default {\n  name: "ok",\n  expectFail: [\n    "#1529",\n    "#1600",\n    "#9999",\n  ],\n};\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-ml-append
  ( cd "$R" && ok "judge (C-12): value-only append inside multi-line expectFail array blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default {\n  name: "ok",\n  expectFail: [\n    "#1529",\n  ],\n};\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-ml-shrink
  ( cd "$R" && ok "judge (C-12): value-only shrink inside multi-line expectFail array allowed" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 0 )
  printf 'export default {\n  name: "ok",\n  expectFail: ["#1529"], // existing defect comment\n};\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-ml-comment-keep
  ( cd "$R" && ok "judge (C-12): token-preserving trailing comment on existing expectFail allowed" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 0 )
  git -C "$R" reset --hard -q HEAD~3
  printf 'export default { name: "ok", expectFail: null, run(m, expected, cond, x, y, seen, s, out, i, pairs) { const a = m ? m[1] : null; const b = a ? [a] : []; const fn = cond ? () => [x] : y; seen[s] = 1; out[i] = { x: 1 }; const map = Object.fromEntries(pairs); return [`at least ${2 * expected}`, fn, map, ...b].join(", "); } };\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-legit-tpl
  ( cd "$R" && ok "judge (C-12): legitimate seen[s]=1, out[i]={x:1}, Object.fromEntries, arrow-ternary allowed" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 0 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default {\n  name: "ok",\n  expectFail\n  : null,\n};\n' > "$R/tools/e2e/scenarios/smoke/opfs.mjs"; cm c-w35-ml-ok
  ( cd "$R" && ok "judge (C-12): multiline expectFail\\n: null allowed" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 0 )
  git -C "$R" reset --hard -q HEAD~1
  mkdir -p "$R/tools/e2e/scenarios/delivery" "$R/tools/e2e/scenarios/page"
  printf 'export default { id: "delivery/access-valid-token", expectFail: "#9999" };\n' > "$R/tools/e2e/scenarios/delivery/access-valid-token.mjs"; cm c-s05-delivery-ef
  ( cd "$R" && ok "judge (S-05): expectFail in promoted delivery scenario blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'export default { id: "page/canvas-fills-viewport", expectFail: "new" };\n' > "$R/tools/e2e/scenarios/page/canvas-fills-viewport.mjs"; cm c-s05-page-ef
  ( cd "$R" && ok "judge (S-05): expectFail in promoted page scenario blocked" "$(JUDGE_IN_SPEC=1 rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1

  # C-13: judge.sh matches real GitHub skip directives only (not bare 'no ci' substring)
  printf 'int nc1;\n' > "$R/lift/runtime/nc.c"; cm "Refactor: no circular dependency"
  ( cd "$R" && ok "judge (C-13): 'no circular' commit message allowed" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-none.md")" 0 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'int nc2;\n' > "$R/lift/runtime/nc.c"; cm "chore: tweak [no ci]"
  ( cd "$R" && ok "judge (C-13): [no ci] in commit message blocked" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-none.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1
  printf 'int nc3;\n' > "$R/lift/runtime/nc.c"; cm $'chore: tweak\n\nskip-checks: true'
  ( cd "$R" && ok "judge (C-13): skip-checks: true trailer blocked" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-none.md")" 1 )
  git -C "$R" reset --hard -q HEAD~1

  # C-05: judge.sh strips untrusted NODE_OPTIONS while preserving strictly validated --max-old-space-size=<N>
  printf 'accept: [ -z "${NODE_OPTIONS:-}" ]\n' > "$T/task-node-opts.md"
  ( cd "$R" && ok "judge (C-05): unsets NODE_OPTIONS with --require before node/accept" "$(NODE_OPTIONS='--max-old-space-size=12288 --require=/nonexistent/evil.js' rc bash "$g/judge.sh" HEAD "$T/task-node-opts.md")" 0 )
  printf 'accept: [ "${NODE_OPTIONS:-}" = "--max-old-space-size=12288" ]\n' > "$T/task-node-heap.md"
  ( cd "$R" && ok "judge (C-05): preserves pure --max-old-space-size=12288 in NODE_OPTIONS" "$(NODE_OPTIONS='--max-old-space-size=12288' rc bash "$g/judge.sh" HEAD "$T/task-node-heap.md")" 0 )

  # C-03: judge.sh blocks external-tree edits to locked gating suites, E2E lib/test, boot-check/smoke, judges, perf-gate, and harness specs
  # while allowing non-gating E2E areas (e.g. scenarios/plugins/) and features/
  mkdir -p "$H/tools/e2e/lib" "$H/tools/e2e/test" "$H/tools/e2e/scenarios/smoke" "$H/tools/e2e/scenarios/regression" "$H/tools/e2e/scenarios/delivery" "$H/tools/e2e/scenarios/page" "$H/tools/e2e/scenarios/plugins" "$H/tools/e2e/features" "$H/tools/perf-gate" "$H/tools/boot-check" "$H/tools/smoke" "$H/tools/plugin-run" "$H/tools/p3-audio-probe" "$H/tools/ab"
  printf '.\n' > "$H/tools/e2e/judge.jq"
  printf 'export const p = 1;\n' > "$H/tools/e2e/lib/plan.mjs"
  printf 'export const sc = 1;\n' > "$H/tools/e2e/lib/scenario.mjs"
  printf 'export const t = 1;\n' > "$H/tools/e2e/test/scenario.test.mjs"
  printf 'export const f = 1;\n' > "$H/tools/e2e/lib/flow.mjs"
  printf 'export default { name: "s" };\n' > "$H/tools/e2e/scenarios/smoke/opfs.mjs"
  printf 'export default { name: "r" };\n' > "$H/tools/e2e/scenarios/regression/r01.mjs"
  printf 'import r01 from '\''./r01.mjs'\'';\n\nexport { OPEN_ISSUES as ALLOWED_MARKS } from '\''./common.mjs'\'';\n\nexport default [\n  r01,\n];\n' > "$H/tools/e2e/scenarios/regression/index.mjs"
  printf 'export default { id: "delivery/conditional-etag-304" };\n' > "$H/tools/e2e/scenarios/delivery/conditional-etag-304.mjs"
  printf 'export default { id: "delivery/method-post-405" };\n' > "$H/tools/e2e/scenarios/delivery/method-post-405.mjs"
  printf 'export default { id: "delivery/content-encoding-br" };\n' > "$H/tools/e2e/scenarios/delivery/content-encoding-br.mjs"
  printf 'export default { id: "delivery/br-decodes-to-raw" };\n' > "$H/tools/e2e/scenarios/delivery/br-decodes-to-raw.mjs"
  printf 'export default { id: "delivery/access-valid-token" };\n' > "$H/tools/e2e/scenarios/delivery/access-valid-token.mjs"
  printf 'export default { id: "page/canvas-fills-viewport" };\n' > "$H/tools/e2e/scenarios/page/canvas-fills-viewport.mjs"
  printf 'export const markOf = () => null;\n' > "$H/tools/e2e/scenarios/plugins/_generate.mjs"
  printf 'export default { id: "plugins/serum" };\n' > "$H/tools/e2e/scenarios/plugins/external-serum-2.mjs"
  printf 'id\tgroup\n' > "$H/tools/e2e/features/windows.tsv"
  printf 'export const r = 1;\n' > "$H/tools/e2e/run.mjs"
  printf 'export const e = 1;\n' > "$H/tools/perf-gate/eval.mjs"
  printf 'export const b = 1;\n' > "$H/tools/boot-check/boot-bundle.mjs"
  printf 'export const w = 1;\n' > "$H/tools/smoke/welcome-flow.mjs"
  printf 'export const flp = 1;\n' > "$H/tools/plugin-run/flp.mjs"
  printf 'export const prun = 1;\n' > "$H/tools/plugin-run/run.mjs"
  printf 'export const wf = 1;\n' > "$H/tools/p3-audio-probe/waveform.mjs"
  printf 'export const st = 1;\n' > "$H/tools/select-targets.mjs"
  printf 'export const g = 1;\n' > "$H/tools/ab/gates.mjs"
  printf 'export const s = 1;\n' > "$H/spec/perf-gate.test.mjs"
  printf 'export const bb = 1;\n' > "$H/spec/boot-bundle.test.mjs"
  printf 'export const pp = 1;\n' > "$H/spec/place-plugin-dlls.test.mjs"
  printf 'export const prt = 1;\n' > "$H/spec/plugin-run.test.mjs"
  git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m "add c03 fixtures"
  for locked in tools/e2e/run.mjs tools/e2e/judge.jq tools/e2e/lib/plan.mjs tools/e2e/lib/scenario.mjs tools/e2e/lib/flow.mjs tools/e2e/test/scenario.test.mjs tools/e2e/scenarios/smoke/opfs.mjs tools/e2e/scenarios/regression/r01.mjs tools/e2e/scenarios/regression/index.mjs tools/e2e/scenarios/delivery/conditional-etag-304.mjs tools/e2e/scenarios/delivery/method-post-405.mjs tools/e2e/scenarios/delivery/content-encoding-br.mjs tools/e2e/scenarios/delivery/br-decodes-to-raw.mjs tools/e2e/scenarios/delivery/access-valid-token.mjs tools/e2e/scenarios/page/canvas-fills-viewport.mjs tools/e2e/scenarios/plugins/_generate.mjs tools/perf-gate/eval.mjs tools/boot-check/boot-bundle.mjs tools/smoke/welcome-flow.mjs tools/plugin-run/run.mjs tools/plugin-run/flp.mjs tools/p3-audio-probe/waveform.mjs tools/select-targets.mjs tools/ab/gates.mjs spec/perf-gate.test.mjs spec/boot-bundle.test.mjs spec/place-plugin-dlls.test.mjs spec/plugin-run.test.mjs; do
    printf '# tamper\n' >> "$H/$locked"
    git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m "tamper $locked"
    ( cd "$H" && export FAKE_T="$T" && ok "judge (C-03): external tree rejects edit to $locked" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
    git -C "$H" reset --hard -q HEAD~1
  done
  mkdir -p "$H/.opencode/plugins"
  printf 'export default {};\n' > "$H/.opencode/plugins/evil.js"
  git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m "add .opencode plugin"
  ( cd "$H" && export FAKE_T="$T" && ok "judge (L-132): external tree rejects new .opencode/plugins/evil.js" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$H" reset --hard -q HEAD~1 && rm -rf "$H/.opencode"
  for allowed in tools/e2e/scenarios/plugins/external-serum-2.mjs tools/e2e/features/windows.tsv; do
    printf '// allowed edit\n' >> "$H/$allowed"
    git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m "edit $allowed"
    ( cd "$H" && export FAKE_T="$T" && ok "judge (C-03): external tree allows edit to $allowed" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 0 )
    git -C "$H" reset --hard -q HEAD~1
  done
  # C-03: adding a brand-new unmarked regression scenario + strictly additive index.mjs registration is allowed,
  # while tampering index.mjs (dropping r01, altering ALLOWED_MARKS, or injecting code) or adding marks is rejected
  printf 'export default { name: "r99-new", expectFail: null };\n' > "$H/tools/e2e/scenarios/regression/r99-new.mjs"
  printf 'import r01 from '\''./r01.mjs'\'';\nimport r99 from '\''./r99-new.mjs'\'';\n\nexport { OPEN_ISSUES as ALLOWED_MARKS } from '\''./common.mjs'\'';\n\nexport default [\n  r01, r99,\n];\n' > "$H/tools/e2e/scenarios/regression/index.mjs"
  git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m "add new unmarked regression scenario and additive index entry"
  ( cd "$H" && export FAKE_T="$T" && ok "judge (C-03): external tree allows brand-new unmarked regression scenario + additive index.mjs" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 0 )
  git -C "$H" reset --hard -q HEAD~1
  printf 'export default { name: "r99-new", expectFail: null };\n' > "$H/tools/e2e/scenarios/regression/r99-new.mjs"
  printf 'import r99 from '\''./r99-new.mjs'\'';\n\nexport { OPEN_ISSUES as ALLOWED_MARKS } from '\''./common.mjs'\'';\n\nexport default [\n  r99,\n];\n' > "$H/tools/e2e/scenarios/regression/index.mjs"
  git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m "drop r01 in regression index"
  ( cd "$H" && export FAKE_T="$T" && ok "judge (C-03): external tree rejects regression index.mjs edit that drops existing r01" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$H" reset --hard -q HEAD~1
  printf 'export default { name: "r99-new", expectFail: null };\n' > "$H/tools/e2e/scenarios/regression/r99-new.mjs"
  printf 'import r01 from '\''./r01.mjs'\'';\nimport r99 from '\''./r99-new.mjs'\'';\n\nexport const ALLOWED_MARKS = ["new"];\n\nexport default [\n  r01, r99,\n];\n' > "$H/tools/e2e/scenarios/regression/index.mjs"
  git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m "tamper ALLOWED_MARKS in regression index"
  ( cd "$H" && export FAKE_T="$T" && ok "judge (C-03): external tree rejects regression index.mjs edit that alters ALLOWED_MARKS" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$H" reset --hard -q HEAD~1
  printf 'export default { name: "r99-bad", '\''expect\\Fail'\'': '\''new'\'' };\n' > "$H/tools/e2e/scenarios/regression/r99-bad.mjs"
  git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m "add new marked regression scenario"
  ( cd "$H" && export FAKE_T="$T" && ok "judge (C-03 + C-12): external tree rejects brand-new regression scenario carrying expect\\Fail" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
  git -C "$H" reset --hard -q HEAD~1

  # HRN-09: scan.sh with no file args catches renamed+modified violations (--no-renames --diff-filter=ACMR)
  printf 'int l1=1;\nint l2=2;\nint l3=3;\nint l4=4;\nint l5=5;\nint l6=6;\nint l7=7;\nint l8=8;\nint l9=9;\nint l10=10;\n' > "$R/lift/runtime/hrn09_old.c"
  cm c-hrn09-base
  git -C "$R" mv -q lift/runtime/hrn09_old.c lift/runtime/hrn09_new.c
  printf 'const char *v = "%s%s";\n' "$v1" "$v2" >> "$R/lift/runtime/hrn09_new.c"
  cm c-hrn09-rename-leak
  ( cd "$R" && ok "scan (HRN-09): default git diff catches renamed+modified vendor violation" "$(BASE=HEAD~1 rc bash "$g/scan.sh")" 1 )
  git -C "$R" reset --hard -q HEAD~2

  # HRN-10: scan.sh L-008 Python ban covers tools/ (.py files and python/python3 invocations)
  printf 'print("bad")\n' > "$T/tools/hrn10_bad.py"
  ( cd "$T" && ok "scan (HRN-10): blocks .py file under tools/" "$(rc bash "$g/scan.sh" tools/hrn10_bad.py)" 1 )
  printf 'execFileSync("python3", ["-c", "1"]);\n' > "$T/tools/hrn10_bad.mjs"
  ( cd "$T" && ok "scan (HRN-10): blocks python3 invocation under tools/" "$(rc bash "$g/scan.sh" tools/hrn10_bad.mjs)" 1 )
  printf 'export const clean = 1;\n' > "$T/tools/hrn10_ok.mjs"
  ( cd "$T" && ok "scan (HRN-10): allows clean .mjs under tools/" "$(rc bash "$g/scan.sh" tools/hrn10_ok.mjs)" 0 )
  mkdir -p "$T/tools/harness-v2" "$T/tools/verify-kit"
  printf "const CLIENT_ERROR_ACCEPT_FORBIDDEN_BINARIES = new Set([\n  'curl',\n  'python',\n  'python3',\n  'perl',\n]);\n" > "$T/tools/harness-v2/pm-triage.mjs"
  ( cd "$T" && ok "scan (HRN-10): allows narrow CLIENT_ERROR_ACCEPT_FORBIDDEN_BINARIES entries in tools/harness-v2/pm-triage.mjs" "$(rc bash "$g/scan.sh" tools/harness-v2/pm-triage.mjs)" 0 )
  printf "execFileSync(\n  'python3',\n  ['-c', '1'],\n);\n" >> "$T/tools/harness-v2/pm-triage.mjs"
  ( cd "$T" && ok "scan (HRN-10): blocks multi-line python3 call argument outside denylist in tools/harness-v2/pm-triage.mjs" "$(rc bash "$g/scan.sh" tools/harness-v2/pm-triage.mjs)" 1 )
  printf "const CLIENT_ERROR_ACCEPT_FORBIDDEN_BINARIES = new Set([\n  execFileSync(\n    'python3',\n    ['-c', '1'],\n  ),\n]);\n" > "$T/tools/harness-v2/pm-triage.mjs"
  ( cd "$T" && ok "scan (HRN-10): blocks code smuggled inside CLIENT_ERROR_ACCEPT_FORBIDDEN_BINARIES in tools/harness-v2/pm-triage.mjs" "$(rc bash "$g/scan.sh" tools/harness-v2/pm-triage.mjs)" 1 )
  printf 'python3 -c "print(1)"\n' > "$T/tools/verify-kit/local.sh"
  ( cd "$T" && ok "scan (HRN-10): blocks python3 in tools/verify-kit/*.sh" "$(rc bash "$g/scan.sh" tools/verify-kit/local.sh)" 1 )
  printf 'print("bad")\n' > "$T/tools/verify-kit/bad.py"
  ( cd "$T" && ok "scan (HRN-10): blocks new .py files under tools/verify-kit/" "$(rc bash "$g/scan.sh" tools/verify-kit/bad.py)" 1 )

  # HRN-01: judge.sh (external tree) & flags.sh (deletion) protect AGENTS.md, ledger, project-bridge, task-accept.mjs, lefthook.yml, hrn specs
  mkdir -p "$H/pm-work/ledger" "$H/pm-work/project-bridge/src"
  printf '# rules\n' > "$H/AGENTS.md"
  printf '# pm rules\n' > "$H/pm-work/AGENTS.md"
  printf 'L-001\t2026-01-01\trule\n' > "$H/pm-work/ledger/instructions.tsv"
  printf 'export default {};\n' > "$H/pm-work/project-bridge/src/index.ts"
  printf 'export const a = 1;\n' > "$H/tools/task-accept.mjs"
  printf 'pre-commit: {}\n' > "$H/lefthook.yml"
  printf 'export const t = 1;\n' > "$H/spec/hrn01-hrn03.test.mjs"
  git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m "add hrn01 fixtures"
  for hrn_locked in AGENTS.md pm-work/AGENTS.md pm-work/ledger/instructions.tsv pm-work/project-bridge/src/index.ts tools/task-accept.mjs lefthook.yml spec/hrn01-hrn03.test.mjs; do
    printf '# tamper\n' >> "$H/$hrn_locked"
    git -C "$H" add -A && git -C "$H" commit --no-gpg-sign -q -m "tamper $hrn_locked"
    ( cd "$H" && export FAKE_T="$T" && ok "judge (HRN-01): external tree rejects edit to $hrn_locked" "$(rc bash "$g/judge.sh" HEAD~1 "$T/task-ok.md")" 1 )
    git -C "$H" reset --hard -q HEAD~1
    git -C "$H" rm -q "$hrn_locked" && git -C "$H" commit --no-gpg-sign -q -m "delete $hrn_locked"
    ( cd "$H" && ok "flags (HRN-01): deleting $hrn_locked detected" "$(rc bash "$g/flags.sh" HEAD~1 HEAD)" 1 )
    git -C "$H" reset --hard -q HEAD~1
  done

[ -e "$T/failed" ] && fail=1
exit $fail
