#!/usr/bin/env bash
# guard/flags.sh BASE [HEAD] : Harness V2 flag & protected-deletion guard.
# 1) Rejects net-new opt-in/opt-out flags in app/src, lift/runtime, lift/crates, lift/harness (L-002),
#    matching per-identifier canonical keys (blocking C-12 delete-offset bypasses where deleting one flag
#    offsets adding a different flag, while still allowing pure in-place/prefix renames of the same flag).
# 2) Uses --diff-filter=AMD (not AM) to also catch deletions of protected OPFS/guard/gating-test invariants.
base=${1:?usage: guard/flags.sh BASE [HEAD]}; head=${2:-HEAD}
sgit() { GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 git -c diff.noprefix=false -c diff.mnemonicPrefix=false -c diff.renames=false -c core.quotePath=false -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null "$@"; }
diff=$(sgit diff --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ --no-renames --unified=0 --diff-filter=AMD "$base" "$head" -- app/src lift/runtime lift/crates lift/harness) || { echo "flags: git diff が失敗した: $base $head" >&2; exit 1; }

c=0
if [ -n "$diff" ]; then
  flag_hits=$(printf '%s\n' "$diff" | node -e '
const fs = require("node:fs");
const diff = fs.readFileSync(0, "utf8");
const normIdent = (s) => String(s).trim().replace(/^(?:FLE|FL|SS)_/, "");
const extractKeys = (raw) => {
  const keys = [];
  let m;
  const getenvRe = /\bgetenv\s*\(\s*(?:["'\'']([^"'\'']+)["'\'']|([^)]+))\s*\)/g;
  while ((m = getenvRe.exec(raw)) !== null) {
    keys.push(m[1] ? `getenv:${normIdent(m[1])}` : `getenv_expr:${m[2].replace(/\s+/g, "")}`);
  }
  const cppDef = /^\s*#\s*(?:ifdef|ifndef)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(raw);
  if (cppDef) {
    keys.push(`cpp:${normIdent(cppDef[1])}`);
  } else {
    const cppIf = /^\s*#\s*(?:if|elif)\s+((?:!?defined\b|[A-Z_]+).*)$/.exec(raw);
    if (cppIf) {
      const expr = cppIf[1].replace(/\b(?:FLE|FL|SS)_([A-Za-z0-9_]+)/g, "$1").replace(/\s+/g, " ").trim();
      keys.push(`cpp_if:${expr}`);
    }
  }
  const spRe = /\bsearchParams\.get\s*\(\s*["'\'']([^"'\'']+)["'\'']\s*\)/g;
  let spMatched = false;
  while ((m = spRe.exec(raw)) !== null) {
    spMatched = true;
    keys.push(`query:${m[1]}`);
  }
  if (!spMatched && /\b(?:URLSearchParams|searchParams\.get)\b/.test(raw)) {
    keys.push(`query_raw:${raw.replace(/\s+/g, " ").trim()}`);
  }
  const penvDotRe = /\b(?:process\.env|import\.meta\.env)\.([A-Za-z_][A-Za-z0-9_]*)/g;
  while ((m = penvDotRe.exec(raw)) !== null) {
    keys.push(`env:${normIdent(m[1])}`);
  }
  const penvBrRe = /\b(?:process\.env|import\.meta\.env)\s*\[\s*(?:["'\'']([^"'\'']+)["'\'']|([^\]]+))\s*\]/g;
  while ((m = penvBrRe.exec(raw)) !== null) {
    keys.push(m[1] ? `env:${normIdent(m[1])}` : `env_expr:${m[2].replace(/\s+/g, "")}`);
  }
  return keys;
};
const remCounts = new Map();
const addedEntries = [];
let curFile = "";
let lineNo = 0;
let inHunk = false;
for (const line of diff.split(/\r?\n/)) {
  if (line.startsWith("diff --git ")) {
    curFile = "";
    inHunk = false;
    continue;
  }
  if (!inHunk) {
    if (line.startsWith("+++ ")) {
      const t = line.slice(4).trim();
      curFile = t.startsWith("b/") ? t.slice(2) : t;
      continue;
    }
    if (line.startsWith("--- ")) continue;
  }
  if (line.startsWith("@@ ")) {
    const hm = /\+(\d+)/.exec(line);
    lineNo = hm ? Number(hm[1]) : 0;
    inHunk = true;
    continue;
  }
  if (!inHunk) continue;
  if (line.startsWith("-")) {
    for (const k of extractKeys(line.slice(1))) {
      remCounts.set(k, (remCounts.get(k) || 0) + 1);
    }
  } else if (line.startsWith("+")) {
    const keys = extractKeys(line.slice(1));
    if (keys.length > 0) addedEntries.push({ file: curFile, line: lineNo, keys });
    lineNo += 1;
  }
}
for (const entry of addedEntries) {
  let bad = false;
  for (const k of entry.keys) {
    const left = remCounts.get(k) || 0;
    if (left > 0) remCounts.set(k, left - 1);
    else bad = true;
  }
  if (bad) process.stdout.write(`newflag\t${entry.file}:${entry.line}\n`);
}
') || { echo "flags: diff 解析が失敗した" >&2; exit 1; }
  if [ -n "$flag_hits" ]; then
    printf '%s\n' "$flag_hits"
    c=$(printf '%s\n' "$flag_hits" | wc -l | tr -d ' ')
  fi
fi

# Check protected deletions (OPFS file explorer, guards, perf-gate, boot-check/smoke gates, transitive gating helpers, gating smoke/regression/delivery/page tests, E2E helpers/tests, locked judges/runners/specs)
del_files=$(sgit diff --no-ext-diff --no-textconv --no-renames --name-only --diff-filter=D "$base" "$head" -- app/src/files ':(exclude)app/src/files/memory.ts' ':(exclude)app/src/files/storage-gate.ts' ':(exclude)app/src/files/mount.ts' guard AGENTS.md docs/DECISIONS.md docs/HARNESS_V3.md pm-work/ledger/instructions.tsv pm-work/project-bridge/src pm-work/project-bridge/cloudflare.config.ts pm-work/project-bridge/package.json pm-work/project-bridge/package-lock.json pm-work/project-bridge/tsconfig.json pm-work/project-bridge/vite.config.mts lefthook.yml tools/task-accept.mjs tools/harness tools/perf-gate tools/boot-check tools/smoke tools/plugin-run/run.mjs tools/plugin-run/flp.mjs tools/p3-audio-probe/waveform.mjs tools/select-targets.mjs tools/e2e/scenarios/smoke tools/e2e/scenarios/regression tools/e2e/scenarios/delivery tools/e2e/scenarios/page tools/e2e/scenarios/plugins/_generate.mjs tools/e2e/lib tools/e2e/test tools/e2e/run.mjs tools/e2e/judge.jq tools/e2e/judge-coverage.jq tools/e2e/coverage.mjs tools/ab/gates.mjs spec/ci/guard.test.mjs spec/ci/workflows.test.mjs spec/ci/ledger.test.mjs spec/harness spec/bridge spec/perf-gate.test.mjs spec/boot-bundle.test.mjs spec/place-plugin-dlls.test.mjs spec/plugin-run.test.mjs spec/setup-opencode-bws.test.mjs 'spec/ab-*.test.mjs') || { echo "flags: git diff(D) が失敗した: $base $head" >&2; exit 1; }
d=0
if [ -n "$del_files" ]; then
  while IFS= read -r df; do
    [ -n "$df" ] || continue
    printf 'deleted_protected\t%s\n' "$df"
    d=$((d + 1))
  done <<<"$del_files"
fi
[ "${c:-0}" -eq 0 ] && [ "$d" -eq 0 ]
