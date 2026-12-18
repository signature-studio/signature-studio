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
  local here root cwd_real git_common git_cfg pre_head gating_mb gating_patch cmd accept_out accept_rc s out
  local -a changed_amd files gating_files
  here=$(cd "$(dirname "$0")" && pwd)
  root=$(cd "$here/.." && pwd)
  cwd_real=$(pwd -P)
  local safe_node_opts=""
  if [[ "${NODE_OPTIONS:-}" =~ ^--max-old-space-size=[0-9]+$ ]]; then safe_node_opts="$NODE_OPTIONS"; fi
  unset BASH_ENV ENV NODE_OPTIONS GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_EXEC_PATH LD_PRELOAD
  [ -n "$safe_node_opts" ] && export NODE_OPTIONS="$safe_node_opts"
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
  if sgit log --format=%B "$base..HEAD" | grep -qiE '\[(skip ci|ci skip|no[ _]ci|skip actions|actions skip)\]|^[[:space:]]*skip-checks[[:space:]]*:[[:space:]]*true([[:space:]]|$)'; then echo "judge: commit の題名・本文に、deploy を止めるマーカー([skip ci] など)がある"; exit 1; fi

  # Block weakening gating smoke/regression/delivery/page scenarios with expectFail / expectStop:
  # 1) Hunk-level literal/multiline/quoted/escaped/concatenated check (raw added lines)
  # 2) Full-file merge-base vs HEAD comparison (catches value-only edits inside multi-line entries & non-key expectFail)
  # Arbitrary dynamic JS mutations are additionally enforced at runtime by locked tools/e2e/lib/{scenario,plan}.mjs, run.mjs, and judge.jq.
  mapfile -d '' gating_files < <(sgit diff --no-ext-diff --no-textconv --no-renames -z --name-only --diff-filter=AM "$base"...HEAD -- tools/e2e/scenarios/smoke tools/e2e/scenarios/regression tools/e2e/scenarios/delivery tools/e2e/scenarios/page)
  if [ "${#gating_files[@]}" -gt 0 ]; then
    gating_mb=$(sgit merge-base "$base" HEAD 2>/dev/null || printf '%s' "$base")
    gating_patch=$(sgit diff --no-ext-diff --no-textconv --no-renames --unified=0 --diff-filter=AM "$base"...HEAD -- tools/e2e/scenarios/smoke tools/e2e/scenarios/regression tools/e2e/scenarios/delivery tools/e2e/scenarios/page)
    if ! printf '%s\n' "$gating_patch" | node -e '
const fs = require("node:fs");
const { execFileSync, spawnSync } = require("node:child_process");
const patch = fs.readFileSync(0, "utf8");
const mb = process.argv[1];
const gatingFiles = process.argv.slice(2);
const gitEnv = { ...process.env, PATH: process.env.TRUSTED_SYS_PATH || process.env.PATH, GIT_NO_REPLACE_OBJECTS: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1" };
const gitBaseArgs = ["-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "diff.renames=false", "-c", "core.quotePath=false", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.attributesFile=/dev/null"];
const sgitShow = (spec) => execFileSync("git", [...gitBaseArgs, "show", spec], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: gitEnv });
const sgitExists = (spec) => spawnSync("git", [...gitBaseArgs, "cat-file", "-e", spec], { stdio: "ignore", env: gitEnv }).status === 0;
const stripRemovedComments = (src) =>
  String(src || "").split(/\r?\n/).filter((l) => !/^\s*(?:\/\/|\/\*|\*)/.test(l)).map((l) => l.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/, "")).join("\n");
const stripJsCommentsSafe = (src) => {
  const s = String(src || "");
  let out = "", lastCode = "";
  const ctx = ["code"];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i], top = ctx[ctx.length - 1];
    if (top === "\x27" || top === "\"") { out += ch; if (ch === "\\" && i + 1 < s.length) { out += s[++i]; continue; } if (ch === "\n" || ch === "\r" || ch === top) { ctx.pop(); lastCode = ch; } continue; }
    if (top === "`") { out += ch; if (ch === "\\" && i + 1 < s.length) { out += s[++i]; continue; } if (ch === "`") { ctx.pop(); lastCode = "`"; continue; } if (ch === "$" && s[i + 1] === "{") { out += "{"; ctx.push("tpl"); i++; lastCode = "{"; continue; } continue; }
    if (ch === "/" && s[i + 1] === "*") { const end = s.indexOf("*/", i + 2); if (end < 0) break; out += " "; i = end + 1; continue; }
    if (ch === "/" && s[i + 1] === "/") { const nl = s.indexOf("\n", i + 2); if (nl < 0) break; out += "\n"; i = nl; continue; }
    if (ch === "/" && (lastCode === "" || "=(,[{;:?!&|+-*%^~".includes(lastCode))) {
      let r = i + 1, inCls = false, closed = false;
      for (; r < s.length && s[r] !== "\n" && s[r] !== "\r"; r++) {
        if (s[r] === "\\" && r + 1 < s.length) { r++; continue; }
        if (s[r] === "[") inCls = true;
        else if (s[r] === "]") inCls = false;
        else if (s[r] === "/" && !inCls) { closed = true; break; }
      }
      if (closed) { out += s.slice(i, r + 1); i = r; lastCode = "/"; continue; }
    }
    out += ch;
    if (ch === "\x27" || ch === "\"" || ch === "`") { ctx.push(ch); continue; }
    if (ch === "{") { ctx.push("{"); lastCode = "{"; continue; }
    if (ch === "}" && (top === "tpl" || top === "{")) { ctx.pop(); lastCode = "}"; continue; }
    if (!/\s/.test(ch)) lastCode = ch;
  }
  return out;
};
const decodeEscapes = (src) =>
  String(src || "")
    .replace(/\\\r?\n/g, "")
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (m, h) => { const cp = parseInt(h, 16); return cp <= 0x10ffff ? String.fromCodePoint(cp) : m; })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\(\\|[A-Za-z_$])/g, (m, ch) => (ch === "\\" || /[bfnrtv0]/.test(ch) ? m : ch));
const collapseDynamic = (src) => {
  let out = String(src || "");
  for (let p = 0; p < 6; p++) {
    const nxt = out
      .replace(/`([^`\\]*)\$\{\s*(["\x27`])([^"\x27`\\]*)\2\s*\}([^`\\]*)`/g, "`$1$3$4`")
      .replace(/(["\x27`])([^"\x27`\\]*)\1\s*\+\s*(["\x27`])([^"\x27`\\]*)\3/g, "$1$2$4$1")
      .replace(/(["\x27`])([^"\x27`\\]*)\1\s*\.\s*concat\s*\(\s*(["\x27`])([^"\x27`\\]*)\3\s*\)/g, "$1$2$4$1")
      .replace(/\[\s*((?:["\x27`][^"\x27`\\]*["\x27`]\s*(?:,\s*["\x27`][^"\x27`\\]*["\x27`]\s*)*,?\s*))\s*\]\s*\.\s*join\s*\(\s*(["\x27`])\2\s*\)/g, (_, list) => "\x27" + [...list.matchAll(/(["\x27`])([^"\x27`\\]*)\1/g)].map((x) => x[2]).join("") + "\x27");
    if (nxt === out) break;
    out = nxt;
  }
  return out;
};
const isInsideStr = (str, idx) => {
  let q = "", lastCode = "";
  for (let i = 0; i < idx; i++) {
    const ch = str[i];
    if (q) { if (ch === "\\" && i + 1 < idx) { i++; continue; } if ((q === "\x27" || q === "\"") && (ch === "\n" || ch === "\r")) { q = ""; continue; } if (ch === q) { q = ""; lastCode = ch; } }
    else if (ch === "/" && str[i + 1] !== "/" && str[i + 1] !== "*" && (lastCode === "" || "=(,[{;:?!&|+-*%^~".includes(lastCode))) {
      let r = i + 1, inCls = false, closed = false;
      for (; r < idx && str[r] !== "\n" && str[r] !== "\r"; r++) {
        if (str[r] === "\\" && r + 1 < idx) { r++; continue; }
        if (str[r] === "[") inCls = true;
        else if (str[r] === "]") inCls = false;
        else if (str[r] === "/" && !inCls) { closed = true; break; }
      }
      if (closed) { i = r; lastCode = "/"; } else { lastCode = ch; }
    } else if (ch === "\"" || ch === "\x27" || ch === "`") q = ch;
    else if (!/\s/.test(ch)) lastCode = ch;
  }
  return q !== "";
};
const validTerm = (after) => {
  const t = String(after || "").trimStart();
  return t === "" || /^[,});]|^\/\/|^\/\*/.test(t);
};
const parseEntries = (text, removedMode = false) => {
  const flat = removedMode
    ? stripRemovedComments(text).replace(/\s+/g, " ")
    : collapseDynamic(decodeEscapes(text)).replace(/\s+/g, " ");
  const out = [];
  const re = removedMode
    ? /(?:(["\x27])\b(expectFail|expectStop)\b\1|\b(expectFail|expectStop)\b)\s*:/g
    : /(?:["\x27`]|\[["\x27`])?\b(expectFail|expectStop)\b(?:["\x27`]|["\x27`]\])?\s*:/g;
  let m, matchedSpans = [];
  while ((m = re.exec(flat)) !== null) {
    if (removedMode) {
      if (isInsideStr(flat, m.index)) continue;
      const before = flat.slice(0, m.index).trimEnd();
      if (before.length > 0 && !/[{,]$/.test(before)) continue;
    }
    matchedSpans.push([m.index, m.index + m[0].length]);
    const key = removedMode ? (m[2] || m[3]) : m[1];
    const rest = flat.slice(m.index + m[0].length).trimStart();
    if (rest.startsWith("null") && validTerm(rest.slice(4))) { out.push({ key, isNull: true, tokens: [] }); continue; }
    const s = /^(["\x27])(#\d+|new)\1/.exec(rest);
    if (s && validTerm(rest.slice(s[0].length))) { out.push({ key, isNull: false, tokens: [s[2]] }); continue; }
    const a = /^\[([^\]]*)\]/.exec(rest);
    if (a && validTerm(rest.slice(a[0].length))) {
      const inner = a[1].trim();
      if (!inner) { out.push({ key, isNull: false, tokens: null }); continue; }
      const parts = inner.split(",").map((x) => x.trim());
      if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
      const toks = [];
      let ok = parts.length > 0;
      for (const p of parts) { const pm = /^(["\x27])(#\d+|new)\1$/.exec(p); if (!pm) { ok = false; break; } toks.push(pm[2]); }
      out.push({ key, isNull: false, tokens: ok ? toks : null }); continue;
    }
    out.push({ key, isNull: false, tokens: null });
  }
  if (!removedMode) {
    const bareRe = /\b(expectFail|expectStop)\b/g;
    while ((m = bareRe.exec(flat)) !== null) {
      if (!matchedSpans.some(([a, b]) => m.index >= a && m.index < b)) out.push({ key: m[1], isNull: false, tokens: null });
    }
  }
  return out;
};
const parseFileEntries = (src, headMode = false) => {
  const noComments = stripJsCommentsSafe(src);
  const flat = (headMode ? collapseDynamic(decodeEscapes(noComments)) : noComments).replace(/\s+/g, " ");
  const out = [];
  const matchedSpans = [];
  const re = headMode
    ? /(?:["\x27`]|\[["\x27`])?\b(expectFail|expectStop)\b(?:["\x27`]|["\x27`]\])?\s*:/g
    : /(?:(["\x27])\b(expectFail|expectStop)\b\1|\b(expectFail|expectStop)\b)\s*:/g;
  let m;
  while ((m = re.exec(flat)) !== null) {
    if (isInsideStr(flat, m.index)) continue;
    const before = flat.slice(0, m.index).trimEnd();
    if (before.length > 0 && !/[{,]$/.test(before)) continue;
    matchedSpans.push([m.index, m.index + m[0].length]);
    const key = headMode ? m[1] : (m[2] || m[3]);
    const rest = flat.slice(m.index + m[0].length).trimStart();
    if (rest.startsWith("null") && validTerm(rest.slice(4))) { out.push({ key, isNull: true, tokens: [] }); continue; }
    const s = /^(["\x27])(#\d+|new)\1/.exec(rest);
    if (s && validTerm(rest.slice(s[0].length))) { out.push({ key, isNull: false, tokens: [s[2]] }); continue; }
    const a = /^\[([^\]]*)\]/.exec(rest);
    if (a && validTerm(rest.slice(a[0].length))) {
      const inner = a[1].trim();
      if (!inner) { out.push({ key, isNull: false, tokens: null }); continue; }
      const parts = inner.split(",").map((x) => x.trim());
      if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
      const toks = [];
      let ok = parts.length > 0;
      for (const p of parts) { const pm = /^(["\x27])(#\d+|new)\1$/.exec(p); if (!pm) { ok = false; break; } toks.push(pm[2]); }
      out.push({ key, isNull: false, tokens: ok ? toks : null }); continue;
    }
    out.push({ key, isNull: false, tokens: null });
  }
  if (headMode) {
    const bareRe = /\b(expectFail|expectStop)\b/g;
    while ((m = bareRe.exec(flat)) !== null) {
      if (!matchedSpans.some(([a, b]) => m.index >= a && m.index < b)) out.push({ key: m[1], isNull: false, tokens: null });
    }
  }
  return out;
};
const isSubset = (add, rem, strict = false) => {
  if (!Array.isArray(add) || !Array.isArray(rem) || add.length === 0) return false;
  if (strict ? add.length >= rem.length : add.length > rem.length) return false;
  const counts = new Map();
  for (const t of rem) counts.set(t, (counts.get(t) || 0) + 1);
  for (const t of add) { const n = counts.get(t) || 0; if (n <= 0) return false; counts.set(t, n - 1); }
  return true;
};
const files = new Map();
let cur = null, inHunk = false, curAdd = [], curRem = [];
const flushHunk = () => {
  if (!cur) return;
  if (!files.has(cur)) files.set(cur, { addHunks: [], remHunks: [] });
  if (curAdd.length) files.get(cur).addHunks.push(curAdd.join("\n"));
  if (curRem.length) files.get(cur).remHunks.push(curRem.join("\n"));
  curAdd = []; curRem = [];
};
for (const line of patch.split(/\r?\n/)) {
  if (line.startsWith("diff --git ")) { flushHunk(); cur = null; inHunk = false; continue; }
  if (!inHunk) {
    if (line.startsWith("+++ ")) { const t = line.slice(4).trim(); cur = t === "/dev/null" ? null : (t.startsWith("b/") ? t.slice(2) : t); continue; }
    if (line.startsWith("--- ")) continue;
  }
  if (line.startsWith("@@ ")) { flushHunk(); inHunk = true; continue; }
  if (inHunk && cur && line.startsWith("+")) curAdd.push(line.slice(1));
  else if (inHunk && cur && line.startsWith("-")) curRem.push(line.slice(1));
}
flushHunk();
for (const { addHunks, remHunks } of files.values()) {
  const pool = { expectFail: [], expectStop: [] };
  for (const h of remHunks) for (const e of parseEntries(h, true)) if (!e.isNull && Array.isArray(e.tokens) && e.tokens.length) pool[e.key].push({ tokens: e.tokens, used: false });
  pool.expectFail.sort((a, b) => a.tokens.length - b.tokens.length);
  pool.expectStop.sort((a, b) => a.tokens.length - b.tokens.length);
  for (const h of addHunks) {
    for (const e of parseEntries(h, false)) {
      if (e.isNull) continue;
      if (!Array.isArray(e.tokens)) process.exit(1);
      const hit = pool[e.key].find((r) => !r.used && isSubset(e.tokens, r.tokens, false));
      if (!hit) process.exit(1);
      hit.used = true;
    }
  }
}
for (const f of gatingFiles) {
  const baseText = sgitExists(`${mb}:${f}`) ? sgitShow(`${mb}:${f}`) : "";
  const headText = sgitShow(`HEAD:${f}`);
  const bPool = { expectFail: [], expectStop: [] };
  for (const e of parseFileEntries(baseText, false)) if (!e.isNull && Array.isArray(e.tokens) && e.tokens.length) bPool[e.key].push({ tokens: e.tokens, used: false });
  bPool.expectFail.sort((a, b) => a.tokens.length - b.tokens.length);
  bPool.expectStop.sort((a, b) => a.tokens.length - b.tokens.length);
  for (const e of parseFileEntries(headText, true)) {
    if (e.isNull) continue;
    if (!Array.isArray(e.tokens)) process.exit(1);
    const hit = bPool[e.key].find((r) => !r.used && isSubset(e.tokens, r.tokens, false));
    if (!hit) process.exit(1);
    hit.used = true;
  }
}
' -- "$gating_mb" "${gating_files[@]}"; then
      echo "judge: ゲートの E2E シナリオ(smoke/regression)に expectFail/expectStop を足すことは禁止"
      exit 1
    fi
  fi

  # 1) Trusted static/policy/spec gates MUST run BEFORE any untrusted worker tests or accept code
  if [ -d lift/plugins ] && [ -f "$root/tools/place-plugin-dlls.mjs" ]; then node "$root/tools/place-plugin-dlls.mjs" --root "$cwd_real" || echo "judge: 作業ツリーに無い DLL がある、または配置できなかった(上の行。missing はソース元が無いもの、mismatch は sha256 が一致しないもの)"; fi
  if [ "${#files[@]}" -gt 0 ]; then bash "$here/scan.sh" "${files[@]}" || { echo "judge: 違反がある"; exit 1; }; fi
  bash "$here/flags.sh" "$base" HEAD || { echo "judge: 製品に新しいフラグがある、または保護されたファイルが削除された"; exit 1; }

  if [ -z "${JUDGE_IN_SPEC:-}" ] && sgit diff --no-ext-diff --no-textconv -z --name-only --no-renames "$base"...HEAD | grep -zqE '^(tools|guard|spec|[.]github|[.]opencode|pm-work/project-bridge)/|^(AGENTS[.]md|docs/DECISIONS[.]md|docs/HARNESS_V3[.]md|pm-work/ledger/instructions[.]tsv|lefthook[.]yml)$'; then
    if [ "$root" != "$cwd_real" ]; then
      if ! sgit diff --no-ext-diff --no-textconv --no-renames --quiet "$base" HEAD -- guard AGENTS.md docs/DECISIONS.md docs/HARNESS_V3.md pm-work/ledger/instructions.tsv pm-work/project-bridge lefthook.yml tools/task-accept.mjs spec/ci spec/harness spec/bridge spec/perf-gate.test.mjs spec/boot-bundle.test.mjs spec/place-plugin-dlls.test.mjs spec/plugin-run.test.mjs spec/setup-opencode-bws.test.mjs 'spec/ab-*.test.mjs' tools/harness tools/place-plugin-dlls.mjs tools/select-targets.mjs tools/boot-check tools/smoke tools/plugin-run/run.mjs tools/plugin-run/flp.mjs tools/p3-audio-probe/waveform.mjs tools/e2e/run.mjs tools/e2e/judge.jq tools/e2e/judge-coverage.jq tools/e2e/coverage.mjs tools/e2e/scenarios/smoke tools/e2e/scenarios/delivery tools/e2e/scenarios/page tools/e2e/scenarios/plugins/_generate.mjs tools/e2e/lib tools/e2e/test tools/perf-gate tools/ab/gates.mjs .github/workflows .github/actions .opencode; then
        echo "judge: 信頼済み外ツリーの判定中に自己採点対象(guard/spec/harness/gating/.github/.opencode)が変更されたため拒否"
        exit 1
      fi
      # C-03: lock existing regression scenarios & common.mjs while permitting brand-new unmarked regression files
      # plus strictly additive-only registration in tools/e2e/scenarios/regression/index.mjs.
      reg_status=$(sgit diff --no-ext-diff --no-textconv --no-renames --name-status "$base" HEAD -- tools/e2e/scenarios/regression)
      if [ -n "$reg_status" ]; then
        bad_reg=$(printf '%s\n' "$reg_status" | awk -F'\t' '!($1 == "A" && $2 ~ /^tools\/e2e\/scenarios\/regression\/[^\/]+\.mjs$/ && $2 != "tools/e2e/scenarios/regression/index.mjs" && $2 != "tools/e2e/scenarios/regression/common.mjs") && !($1 == "M" && $2 == "tools/e2e/scenarios/regression/index.mjs")')
        if [ -n "$bad_reg" ]; then
          echo "judge: C-03 により既存の regression シナリオまたは common.mjs の変更・削除は拒否"
          exit 1
        fi
        if printf '%s\n' "$reg_status" | grep -q $'^M\ttools/e2e/scenarios/regression/index.mjs$'; then
          added_regs=$(printf '%s\n' "$reg_status" | awk -F'\t' '$1 == "A" { print $2 }')
          reg_mb=$(sgit merge-base "$base" HEAD 2>/dev/null || printf '%s' "$base")
          if [ ! -f "$root/tools/harness/constants.mjs" ] || ! node --input-type=module -e '
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
const [modPath, mb, addedRaw] = process.argv.slice(1);
const { isAdditiveOnlyRegressionIndexChange } = await import(pathToFileURL(modPath).href);
const sgitEnv = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1" };
const show = (spec) => execFileSync("git", ["-c", "core.quotePath=false", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.attributesFile=/dev/null", "show", spec], { encoding: "utf8", env: sgitEnv });
const baseText = show(`${mb}:tools/e2e/scenarios/regression/index.mjs`);
const headText = show("HEAD:tools/e2e/scenarios/regression/index.mjs");
const added = new Set(String(addedRaw || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
process.exit(isAdditiveOnlyRegressionIndexChange(baseText, headText, added) ? 0 : 1);
' -- "$root/tools/harness/constants.mjs" "$reg_mb" "$added_regs"; then
            echo "judge: C-03 により tools/e2e/scenarios/regression/index.mjs は新規追加シナリオの純粋な追記登録のみ許可"
            exit 1
          fi
        fi
      fi
    fi
    harness_specs=()
    for s in spec/ci/*.test.mjs spec/harness/*.test.mjs; do
      [ -f "$s" ] && harness_specs+=("$s")
    done
    if [ "${#harness_specs[@]}" -gt 0 ]; then
      out=$(JUDGE_IN_SPEC=1 node --test "${harness_specs[@]}" 2>&1) || { tail -n 30 <<<"$out"; echo "judge: ハーネスの変更がテストに通らない"; exit 1; }
    fi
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
    if [ "${#changed_amd[@]}" -gt 0 ] && printf '%s\0' "${changed_amd[@]}" | grep -zqE '^lift/crates/ss-wasmgen/' && [ -f lift/Cargo.toml ]; then
      env PATH="${ACCEPT_PATH:-$PATH}" cargo test --locked --manifest-path lift/Cargo.toml -p ss-wasmgen || { echo "judge: ss-wasmgen の単体テストが失敗した"; exit 1; }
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
