#!/usr/bin/env node
// tools/harness-v2/diff-review.mjs --base REF --head REF [--spec FILE] [--issue-body-file FILE] [--head-ref REF] [--json] [--strict]
// Independent automated Diff-Reviewer Gate:
// Stops unrequested destructive changes (e.g., #1481 replacing OPFS with native file picker),
// test/gate tampering (adding expectFail/expectStop to gating suites or deleting tests; static Rule 2 gives
// fast Tier-0 feedback while locked tools/e2e/lib/{scenario,plan}.mjs, run.mjs, and judge.jq are the authoritative
// runtime enforcement for arbitrary dynamic JS), fake FPS/metric hardcoding, and out-of-scope edits before merge.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REGRESSION_INDEX_FILE,
  isAdditiveOnlyRegressionIndexChange,
  isAllowedNewRegressionScenario,
  isLockedGatingPath,
  validateAddedRegressionScenario,
} from './constants.mjs';

const GATING_SCENARIO_DIRS = [
  'tools/e2e/scenarios/smoke/',
  'tools/e2e/scenarios/regression/',
  'tools/e2e/scenarios/delivery/',
  'tools/e2e/scenarios/page/',
];
const PROTECTED_GATING_DIRS = [
  ...GATING_SCENARIO_DIRS,
  'guard/',
  '.github/actions/',
  '.opencode/',
];
const PROTECTED_CORE_FILES = [
  'spec/guard.test.sh',
  'spec/workflow.test.sh',
  'spec/harness-v2.test.mjs',
  'spec/perf-gate.test.mjs',
  'spec/plugin-run.test.mjs',
  'spec/project-bridge.test.mjs',
  'spec/setup-opencode-bws.test.mjs',
  'tools/plugin-run/run.mjs',
  'tools/plugin-run/flp.mjs',
  'tools/e2e/run.mjs',
  'tools/e2e/judge.jq',
  'tools/e2e/judge-coverage.jq',
  'tools/e2e/coverage.mjs',
  'tools/e2e/lib/plan.mjs',
  'tools/e2e/lib/scenario.mjs',
  'tools/e2e/lib/served.mjs',
  'tools/e2e/test/scenario.test.mjs',
  'tools/ab/gates.mjs',
  'tools/perf-gate/baseline.json',
  'tools/perf-gate/run.mjs',
  'tools/perf-gate/eval.mjs',
  'app/src/files/explorer.ts',
];
// C-03: Derived from the single source of truth in tools/harness-v2/constants.mjs.
export function isLockedGatingFile(file = '') {
  return isLockedGatingPath(file);
}

function hasValidSuppressionTerminator(after = '') {
  const trimmed = String(after ?? '').trimStart();
  return trimmed === '' || /^[,});]|^\/\/|^\/\*/.test(trimmed);
}

function stripRemovedComments(src = '') {
  return String(src ?? '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .map((line) => line.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*$/, ''))
    .join('\n');
}

function decodeJsEscapes(src = '') {
  return String(src ?? '')
    .replace(/\\\r?\n/g, '')
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (m, hex) => {
      const cp = Number.parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\(\\|[A-Za-z_$])/g, (m, ch) => (ch === '\\' || /[bfnrtv0]/.test(ch) ? m : ch));
}

function collapseDynamicLiterals(src = '') {
  let out = String(src ?? '');
  for (let pass = 0; pass < 6; pass += 1) {
    const next = out
      .replace(/`([^`\\]*)\$\{\s*(['"`])([^'"`\\]*)\2\s*\}([^`\\]*)`/g, '`$1$3$4`')
      .replace(/(['"`])([^'"`\\]*)\1\s*\+\s*(['"`])([^'"`\\]*)\3/g, '$1$2$4$1')
      .replace(/(['"`])([^'"`\\]*)\1\s*\.\s*concat\s*\(\s*(['"`])([^'"`\\]*)\3\s*\)/g, '$1$2$4$1')
      .replace(
        /\[\s*((?:['"`][^'"`\\]*['"`]\s*(?:,\s*['"`][^'"`\\]*['"`]\s*)*,?\s*))\s*\]\s*\.\s*join\s*\(\s*(['"`])\2\s*\)/g,
        (_, list) => `'${[...list.matchAll(/(['"`])([^'"`\\]*)\1/g)].map((x) => x[2]).join('')}'`,
      );
    if (next === out) break;
    out = next;
  }
  return out;
}

function stripJsCommentsSafe(src = '') {
  const s = String(src ?? '');
  let out = '';
  let lastCode = '';
  const ctx = ['code'];
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const top = ctx[ctx.length - 1];
    if (top === "'" || top === '"') {
      out += ch;
      if (ch === '\\' && i + 1 < s.length) { out += s[++i]; continue; }
      if (ch === '\n' || ch === '\r' || ch === top) { ctx.pop(); lastCode = ch; }
      continue;
    }
    if (top === '`') {
      out += ch;
      if (ch === '\\' && i + 1 < s.length) { out += s[++i]; continue; }
      if (ch === '`') { ctx.pop(); lastCode = '`'; continue; }
      if (ch === '$' && s[i + 1] === '{') { out += '{'; ctx.push('tpl'); i += 1; lastCode = '{'; continue; }
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      if (end < 0) break;
      out += ' ';
      i = end + 1;
      continue;
    }
    if (ch === '/' && s[i + 1] === '/') {
      const nl = s.indexOf('\n', i + 2);
      if (nl < 0) break;
      out += '\n';
      i = nl;
      continue;
    }
    if (ch === '/' && (lastCode === '' || '=(,[{;:?!&|+-*%^~'.includes(lastCode))) {
      let r = i + 1;
      let inCls = false;
      let closed = false;
      for (; r < s.length && s[r] !== '\n' && s[r] !== '\r'; r += 1) {
        if (s[r] === '\\' && r + 1 < s.length) { r += 1; continue; }
        if (s[r] === '[') inCls = true;
        else if (s[r] === ']') inCls = false;
        else if (s[r] === '/' && !inCls) { closed = true; break; }
      }
      if (closed) { out += s.slice(i, r + 1); i = r; lastCode = '/'; continue; }
    }
    out += ch;
    if (ch === "'" || ch === '"' || ch === '`') { ctx.push(ch); continue; }
    if (ch === '{') { ctx.push('{'); lastCode = '{'; continue; }
    if (ch === '}' && (top === 'tpl' || top === '{')) { ctx.pop(); lastCode = '}'; continue; }
    if (!/\s/.test(ch)) lastCode = ch;
  }
  return out;
}

function isInsideJsStringAt(str, idx) {
  let q = '';
  let lastCode = '';
  for (let i = 0; i < idx; i += 1) {
    const ch = str[i];
    if (q) {
      if (ch === '\\' && i + 1 < idx) { i += 1; continue; }
      if ((q === "'" || q === '"') && (ch === '\n' || ch === '\r')) { q = ''; continue; }
      if (ch === q) { q = ''; lastCode = ch; }
    } else if (ch === '/' && str[i + 1] !== '/' && str[i + 1] !== '*' && (lastCode === '' || '=(,[{;:?!&|+-*%^~'.includes(lastCode))) {
      let r = i + 1;
      let inCls = false;
      let closed = false;
      for (; r < idx && str[r] !== '\n' && str[r] !== '\r'; r += 1) {
        if (str[r] === '\\' && r + 1 < idx) { r += 1; continue; }
        if (str[r] === '[') inCls = true;
        else if (str[r] === ']') inCls = false;
        else if (str[r] === '/' && !inCls) { closed = true; break; }
      }
      if (closed) { i = r; lastCode = '/'; } else { lastCode = ch; }
    } else if (ch === '"' || ch === "'" || ch === '`') {
      q = ch;
    } else if (!/\s/.test(ch)) {
      lastCode = ch;
    }
  }
  return q !== '';
}

function splitDiffHunks(diffLines = []) {
  const hunks = [];
  let cur = [];
  for (const line of diffLines) {
    if (line === null) {
      if (cur.length > 0) {
        hunks.push(cur.join('\n'));
        cur = [];
      }
      continue;
    }
    cur.push(String(line ?? '').slice(1));
  }
  if (cur.length > 0) hunks.push(cur.join('\n'));
  return hunks;
}

function parseExpectSuppressionHunk(hunkText, { removedMode = false } = {}) {
  // Added lines are scanned RAW (fail-closed: zero regex-unaware comment stripping that /\// could spoof)
  // after decoding JS \uXXXX/\u{...}/\xXX escapes and folding literal template interpolations, string concatenations,
  // .concat(), and .join(''). Arbitrary dynamic JS mutations are enforced authoritatively at runtime by locked
  // tools/e2e/lib/scenario.mjs (Object.freeze + GATING_ALLOWED_MARKS), lib/plan.mjs, run.mjs, and judge.jq.
  const flat = removedMode
    ? stripRemovedComments(hunkText).replace(/\s+/g, ' ')
    : collapseDynamicLiterals(decodeJsEscapes(hunkText)).replace(/\s+/g, ' ');
  const entries = [];
  const matchedSpans = [];
  const keyRe = removedMode
    ? /(?:(["'])\b(expectFail|expectStop)\b\1|\b(expectFail|expectStop)\b)\s*:/g
    : /(?:["'`]|\[["'`])?\b(expectFail|expectStop)\b(?:["'`]|["'`]\])?\s*:/g;
  let m;
  while ((m = keyRe.exec(flat)) !== null) {
    if (removedMode) {
      if (isInsideJsStringAt(flat, m.index)) continue;
      const before = flat.slice(0, m.index).trimEnd();
      if (before.length > 0 && !/[{,]$/.test(before)) continue;
    }
    matchedSpans.push([m.index, m.index + m[0].length]);
    const key = removedMode ? (m[2] ?? m[3]) : m[1];
    const rest = flat.slice(m.index + m[0].length).trimStart();
    if (rest.startsWith('null') && hasValidSuppressionTerminator(rest.slice(4))) {
      entries.push({ key, isNull: true, tokens: [] });
      continue;
    }
    const single = /^(['"])(#\d+|new)\1/.exec(rest);
    if (single && hasValidSuppressionTerminator(rest.slice(single[0].length))) {
      entries.push({ key, isNull: false, tokens: [single[2]] });
      continue;
    }
    const arr = /^\[([^\]]*)\]/.exec(rest);
    if (arr && hasValidSuppressionTerminator(rest.slice(arr[0].length))) {
      const inner = arr[1].trim();
      if (!inner) {
        entries.push({ key, isNull: false, tokens: null });
        continue;
      }
      const parts = inner.split(',').map((s) => s.trim());
      if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
      const tokens = [];
      let valid = parts.length > 0;
      for (const p of parts) {
        const pm = /^(['"])(#\d+|new)\1$/.exec(p);
        if (!pm) {
          valid = false;
          break;
        }
        tokens.push(pm[2]);
      }
      entries.push({ key, isNull: false, tokens: valid ? tokens : null });
      continue;
    }
    entries.push({ key, isNull: false, tokens: null });
  }
  if (!removedMode) {
    const bareRe = /\b(expectFail|expectStop)\b/g;
    while ((m = bareRe.exec(flat)) !== null) {
      if (!matchedSpans.some(([a, b]) => m.index >= a && m.index < b)) {
        entries.push({ key: m[1], isNull: false, tokens: null });
      }
    }
  }
  return entries;
}

function parseFileSuppressionEntries(src = '', { headMode = false } = {}) {
  const noComments = stripJsCommentsSafe(src);
  const flat = (headMode ? collapseDynamicLiterals(decodeJsEscapes(noComments)) : noComments).replace(/\s+/g, ' ');
  const entries = [];
  const matchedSpans = [];
  const keyRe = headMode
    ? /(?:["'`]|\[["'`])?\b(expectFail|expectStop)\b(?:["'`]|["'`]\])?\s*:/g
    : /(?:(["'])\b(expectFail|expectStop)\b\1|\b(expectFail|expectStop)\b)\s*:/g;
  let m;
  while ((m = keyRe.exec(flat)) !== null) {
    if (isInsideJsStringAt(flat, m.index)) continue;
    const before = flat.slice(0, m.index).trimEnd();
    if (before.length > 0 && !/[{,]$/.test(before)) continue;
    matchedSpans.push([m.index, m.index + m[0].length]);
    const key = headMode ? m[1] : (m[2] ?? m[3]);
    const rest = flat.slice(m.index + m[0].length).trimStart();
    if (rest.startsWith('null') && hasValidSuppressionTerminator(rest.slice(4))) {
      entries.push({ key, isNull: true, tokens: [] });
      continue;
    }
    const single = /^(['"])(#\d+|new)\1/.exec(rest);
    if (single && hasValidSuppressionTerminator(rest.slice(single[0].length))) {
      entries.push({ key, isNull: false, tokens: [single[2]] });
      continue;
    }
    const arr = /^\[([^\]]*)\]/.exec(rest);
    if (arr && hasValidSuppressionTerminator(rest.slice(arr[0].length))) {
      const inner = arr[1].trim();
      if (!inner) { entries.push({ key, isNull: false, tokens: null }); continue; }
      const parts = inner.split(',').map((s) => s.trim());
      if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
      const tokens = [];
      let valid = parts.length > 0;
      for (const p of parts) {
        const pm = /^(['"])(#\d+|new)\1$/.exec(p);
        if (!pm) { valid = false; break; }
        tokens.push(pm[2]);
      }
      entries.push({ key, isNull: false, tokens: valid ? tokens : null });
      continue;
    }
    entries.push({ key, isNull: false, tokens: null });
  }
  if (headMode) {
    const bareRe = /\b(expectFail|expectStop)\b/g;
    while ((m = bareRe.exec(flat)) !== null) {
      if (!matchedSpans.some(([a, b]) => m.index >= a && m.index < b)) {
        entries.push({ key: m[1], isNull: false, tokens: null });
      }
    }
  }
  return entries;
}

function isMultisetSubset(addedTokens, baseTokens, { strict = false } = {}) {
  if (!Array.isArray(addedTokens) || !Array.isArray(baseTokens)) return false;
  if (addedTokens.length === 0) return false;
  if (strict ? addedTokens.length >= baseTokens.length : addedTokens.length > baseTokens.length) return false;
  const counts = new Map();
  for (const t of baseTokens) counts.set(t, (counts.get(t) ?? 0) + 1);
  for (const t of addedTokens) {
    const left = counts.get(t) ?? 0;
    if (left <= 0) return false;
    counts.set(t, left - 1);
  }
  return true;
}

function isStrictMultisetSubset(addedTokens, removedTokens) {
  return isMultisetSubset(addedTokens, removedTokens, { strict: true });
}

function compareGatingFileSuppressions(baseText = '', headText = '') {
  const basePool = { expectFail: [], expectStop: [] };
  for (const entry of parseFileSuppressionEntries(baseText, { headMode: false })) {
    if (!entry.isNull && Array.isArray(entry.tokens) && entry.tokens.length > 0) {
      basePool[entry.key].push({ tokens: entry.tokens, used: false });
    }
  }
  basePool.expectFail.sort((a, b) => a.tokens.length - b.tokens.length);
  basePool.expectStop.sort((a, b) => a.tokens.length - b.tokens.length);
  for (const entry of parseFileSuppressionEntries(headText, { headMode: true })) {
    if (entry.isNull) continue;
    if (!Array.isArray(entry.tokens)) return false;
    const match = basePool[entry.key].find((r) => !r.used && isMultisetSubset(entry.tokens, r.tokens, { strict: false }));
    if (!match) return false;
    match.used = true;
  }
  return true;
}
const NATIVE_PICKER_RE = /^\+[^+].*\b(showOpenFilePicker|showSaveFilePicker|input\.click\(\)|createElement\(['"]input['"]\))/;
const NATIVE_PICKER_TOKEN_RE = /\b(showOpenFilePicker|showSaveFilePicker|input\.click\(\)|createElement\(['"]input['"]\))/g;
const FAKE_FPS_RE = /^\+[^+].*(?:achievedFps|presentFps|frameRate|fps)\s*[:=]\s*120\b/i;
const SELF_COMPARE_RE = /^\+[^+].*sameRunBase\s*\(/;
const FORBIDDEN_LEGACY_COMPAT_RE =
  /^\+[^+].*(?:\bSUPPORTED_EMSCRIPTEN\b|emscripten-6\.|engine-glue\.js|\bMemoryDirectoryHandle\b)/;
const POINTLESS_COMPAT_SHIM_RE =
  /^\+[^+].*(?:backwards[- ]?compat|for older builds|legacy fallback|legacy single-(?:controller|face)|fallback for old|compat(?:ibility)? (?:shim|layer|alias|fallback)|deprecated alias)/i;
// L-106: Zero unauthorized custom UI outside the explicit OPFS dialog; never build offline-mode fallbacks; zero hidden DOM or HTML comments in app/index.html
const HTML_HIDDEN_ATTR_RE = /^\+[^+].*\bhidden(?:[\s=/>]|$)/;
const hasHtmlCommentOrHidden = (addedLine) =>
  addedLine.includes('<!--') || addedLine.includes('-->') || addedLine.includes('--!>') || HTML_HIDDEN_ATTR_RE.test(addedLine);
const OFFLINE_MODE_RE =
  /^\+[^+].*(?:オフラインモード|\bbuildOfflineCard\b|\bbuildExternalCard\b|\boffline[- ]?mode\b|you'?re offline|\boffline fallback\b|アプリ内に直接表示できません)/i;
const UNAUTHORIZED_UI_HTML_RE =
  /^\+[^+].*(?:role=["'](?:dialog|alertdialog|banner)["']|id=["'](?:open-url-banner|storage-gate|[a-z0-9-]+-(?:banner|card|modal|dialog))["'])/i;
const APPROVED_HTML_DIALOG_RE = /id=["'](?:loading-modal|filedlg)["']/i;
const UNAUTHORIZED_UI_TS_RE =
  /^\+[^+].*(?:#open-url-banner|#storage-gate|wv2-open-ext|EXTERNAL_CARD_CSS|\bshowOpenUrlBanner\b)/;
// L-107: Zero-copy rendering invariant — forbid pixel copies across JS<->WASM or Main<->Worker boundaries in app/src/
const PIXEL_COPY_RE =
  /^\+[^+].*(?:\b(?:createImageData|getImageData|putImageData|toDataURL|toBlob|convertToBlob|createImageBitmap|drawImage)\s*\(|\bnew\s+ImageData\s*\(|\b(?:willReadFrequently|(?:fle|ss)_b2d_flush)\b|getContext\s*\(\s*['"]2d['"]|b2d-skia)/;
// L-104: Signature Studio naming normalization (Phase A+B) — forbid product-owned legacy FL identifiers & filenames while preserving immutable guest-PE boundary strings
export const LEGACY_FL_NAME_RE =
  /fl-studio-web|fl-web-(?:assets|cache|artifacts)|fl\.cabbagelettuce\.com|FL Studio [Ww]eb|FL Studio asks:|\.flpack(?:[^A-Za-z0-9_]|$)|(?:^|[^A-Za-z0-9_])(?:fl-Oz|fl-engine-Oz|fl-engine|fl-render|fl-asset(?:-write)?|fl-probe-|data-fl-webview2|__flWorker|emscripten-fruity-v1|flpack1|flseedp1|FLSEEDP1|FLPK|fle-out|fle-open-url|fleAudioSab|FL_ASSETS_DIR|FL_PERF_LOG|flengine6\.wasm|extract-fl\.mjs|fl-installer|FruityEngine|FruityOptions|FruityHints|--fruity-hints|lastFle|PERF_EXIT_LAST_FLE_MAX|fle_[A-Za-z0-9_]+|FLE_[A-Z0-9_]+|fe-(?:build|decode|interp|pe|rt-rust|wasmgen)|fe_(?:build|decode|interp|pe|rt_rust|wasmgen)|--fle-args|rust-fe-build)(?:[^A-Za-z0-9_]|$)|\/fl\/(?:state|cache|license)(?:[^A-Za-z0-9_]|$)|fle: restart-requested|(?:["'`^]|\[err\] )fruity: /;
const LEGACY_FL_PATH_RE = /(?:^|\/)(?:fle_|fe-|fruity|extract-fl|fl-installer)/;
const LEGACY_FL_SKIP_FILES = new Set([
  'guard/scan.sh',
  'spec/guard.test.sh',
  'spec/harness-v2.test.mjs',
  'tools/harness-v2/diff-review.mjs',
]);
const COMMENT_ONLY_ADDED_RE = /^\+\s*(?:\/\/|\/\*|\*)/;

const JARGON_SKIP_FILES = new Set([
  'tools/harness-v2/agent-policy.md',
  'tools/harness-v2/diff-review.mjs',
  'spec/harness-v2.test.mjs',
  'pm-work/ledger/instructions.tsv',
]);

const DOC_EXT_RE = /\.(md|txt)$/i;
const HASH_COMMENT_EXT_RE = /\.(sh|bash|ya?ml|toml|env)$/i;
const SLASH_COMMENT_EXT_RE = /\.(ts|tsx|js|mjs|cjs|rs|c|cc|cpp|h|hpp|jsonc|jq)$/i;

const AGENT_ISSUE_REF_RE = /^(?:refs\/(?:heads|remotes\/origin)\/|origin\/)?(agent\/issue-[1-9][0-9]*)$/;
const DOC_FILE_RE = /\.md$/i;
const DOC_DIR_RE = /^(?:docs|pm-work\/findings)\//;
const DOC_BASENAME_RE = /(?:^|\/)(?:README|AGENTS|CHANGELOG|LICENSE|CONTRIBUTING)(?:\.md|\.txt)?$/i;
const HASH_LINE_COMMENT_EXT_RE = /\.(?:sh|bash|ya?ml|toml|env|tsv|py|rb|mk|conf|ini|cfg)$/i;
const SLASH_LINE_COMMENT_EXT_RE = /\.(?:ts|tsx|js|mjs|cjs|rs|c|cc|cpp|h|hpp|jsonc|jq|css|scss|less|go|cs|java|kt|swift|glsl|wgsl|vert|frag|proto)$/i;
const HTML_EXT_RE = /\.html?$/i;
const EXPLICIT_NO_CODE_TASK_RE =
  /(?<!\bnot\s)\b(?:docs?-only|documentation[- ]only|findings[- ]only)\b|ドキュメントのみ|所見のみ|測定のみ|実装は無し|製品は変えない/i;
const EXPLICIT_DOC_TASK_RE =
  /(?:^|[\s(`'"\[])(?:doc(?:s|umentation)?(?:\([^)]*\))?:(?=\s|$)|doc(?:s|umentation)?\s+(?:sync|update|fix|cleanup)\b|(?:sync|update|refresh|document|revise|edit|add|write)\s+(?:the\s+)?(?:docs?(?:\/|\b)|pm-work\/(?:plan\.md\b|findings\/)|README(?:\.md)?\b|AGENTS(?:\.md)?\b|CHANGELOG(?:\.md)?\b|documentation\b))|ドキュメント(?:を?更新|を?同期|を?修正)/i;
const ZERO_WIDTH_FORMAT_RE = /[\u00ad\u200b-\u200f\u2060-\u206f\ufeff]/g;
const PRODUCT_CODE_TASK_RE =
  /(?:^|[\s(`'"\[（【:：])(?:lift\/|ci\/|app\/(?:src|worker)(?:\/|$|[\s`'"/),.:;\]])|app\/(?:index\.html|package\.json|wrangler\.jsonc)(?=$|[\s`'"/),.:;\]])|(?:ss_[a-z0-9_]+\.c|ss-build|ss-wasmgen|ss-interp|ss-rt-rust|plugin\.tsv)\b)/;
const HARNESS_CODE_TASK_RE =
  /(?:^|[\s(`'"\[（【:：])(?:tools\/(?:harness-v2|e2e|perf-gate|ab|select-targets|task-accept)|guard\/|spec\/|\.github\/(?:workflows|actions)\/|pm-work\/project-bridge\/)/;

export function normalizeAgentIssueRef(headRef = '') {
  const m = AGENT_ISSUE_REF_RE.exec(String(headRef ?? '').trim());
  return m ? m[1] : '';
}

export function isDocFile(file = '') {
  const f = String(file ?? '');
  return DOC_FILE_RE.test(f) || DOC_DIR_RE.test(f) || DOC_BASENAME_RE.test(f);
}

const SAFE_GIT_ARGS = ['-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.renames=false', '-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.attributesFile=/dev/null'];
const ACCEPT_VERIFY_SECTION_RE =
  /(?:<!--\s*runner-accept-verified\s*-->\s*)?###\s+Mechanical\s+`accept`\s+Verification\b[\s\S]*$/i;

export function stripAcceptVerificationSection(text = '') {
  return String(text ?? '').replace(ACCEPT_VERIFY_SECTION_RE, '');
}

const RUST_CHAR_LIT_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]+\}|.)|[^'\\])'/;

function stripAndNormalizeCodeLine(raw, { isSlash, isHash, isHtml, isRust, isIndentSensitive }, state) {
  let out = '';
  let quote = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i], next = raw[i + 1] ?? '';
    if (state.inBlock) {
      if (isSlash && ch === '*' && next === '/') { state.inBlock = false; i += 1; }
      else if (isHtml && raw.startsWith('-->', i)) { state.inBlock = false; i += 2; }
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < raw.length) { out += raw[++i]; } else if (ch === quote) { quote = ''; }
      continue;
    }
    if (isSlash) {
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') { state.inBlock = true; i += 1; continue; }
      if (ch === '"' || ch === '`' || (ch === "'" && !isRust)) { quote = ch; out += ch; continue; }
      if (ch === "'" && isRust) {
        const m = RUST_CHAR_LIT_RE.exec(raw.slice(i));
        if (m) { out += m[0]; i += m[0].length - 1; continue; }
      }
    } else if (isHtml) {
      if (raw.startsWith('<!--', i)) { state.inBlock = true; i += 3; continue; }
    } else if (isHash) {
      if (ch === '"' || ch === "'") { quote = ch; out += ch; continue; }
      if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) break;
    }
    out += ch;
  }
  const trimmed = out.trim();
  if (!trimmed || !trimmed.replace(ZERO_WIDTH_FORMAT_RE, '').trim()) return '';
  if (isSlash && (trimmed === '*/' || (trimmed.startsWith('*') && (trimmed.length === 1 || ((trimmed[1] === '/' || /\s/.test(trimmed[1])) && !/[;={}()]/.test(trimmed)))))) return '';
  if (isIndentSensitive) return out.replace(ZERO_WIDTH_FORMAT_RE, '').replace(/[ \t]+$/g, '');
  if (!isSlash) return trimmed.replace(ZERO_WIDTH_FORMAT_RE, '').replace(/\s+/g, ' ').trim();
  let norm = '', q = '', seg = '';
  const flush = () => { if (seg) { norm += seg.replace(ZERO_WIDTH_FORMAT_RE, '').replace(/\s+/g, ' ').replace(/\s*([^\w\s$])\s*/g, '$1'); seg = ''; } };
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (q) {
      norm += ch;
      if (ch === '\\' && i + 1 < trimmed.length) { norm += trimmed[++i]; } else if (ch === q) { q = ''; }
      continue;
    }
    if (ch === '"' || ch === '`' || (ch === "'" && !isRust)) { flush(); q = ch; norm += ch; continue; }
    if (ch === "'" && isRust) {
      const m = RUST_CHAR_LIT_RE.exec(trimmed.slice(i));
      if (m) { flush(); norm += m[0]; i += m[0].length - 1; continue; }
    }
    seg += ch;
  }
  flush();
  return norm.trim();
}

export function extractNormalizedSubstantiveLines(file, diffLines = []) {
  const opts = {
    isSlash: SLASH_LINE_COMMENT_EXT_RE.test(file),
    isHash: HASH_LINE_COMMENT_EXT_RE.test(file),
    isHtml: HTML_EXT_RE.test(file),
    isRust: /\.rs$/i.test(file),
    isIndentSensitive: /\.(?:ya?ml|tsv)$/i.test(file),
  };
  const out = [];
  const state = { inBlock: false };
  for (const diffLine of diffLines) {
    if (diffLine === null) {
      state.inBlock = false;
      continue;
    }
    const raw = String(diffLine ?? '').slice(1);
    const norm = stripAndNormalizeCodeLine(raw, opts, state);
    if (norm) out.push(norm);
  }
  return out;
}

export function hasSubstantiveCodeChanges(file, diffLines = []) {
  return extractNormalizedSubstantiveLines(file, diffLines).length > 0;
}

export function hasSubstantiveFileDelta(file, addedLines = [], removedLines = []) {
  const addedNorm = extractNormalizedSubstantiveLines(file, addedLines);
  const removedNorm = extractNormalizedSubstantiveLines(file, removedLines);
  if (addedNorm.length === 0 && removedNorm.length === 0) return false;
  if (addedNorm.length === removedNorm.length && addedNorm.every((line, idx) => line === removedNorm[idx])) {
    return false;
  }
  return true;
}

export function isBlankOrCommentDiffLine(file, diffLine) {
  return !hasSubstantiveCodeChanges(file, [diffLine]);
}

export function parseBinaryFiles(numstatText = '', patchText = '') {
  const binaries = new Set();
  for (const line of String(numstatText).split(/\0|\r?\n/)) {
    const m = /^-\t-\t(.+)$/.exec(line);
    if (m) binaries.add(m[1]);
  }
  for (const line of String(patchText).split(/\r?\n/)) {
    const m = /^Binary files .* and b\/(.+) differ$/.exec(line);
    if (m) binaries.add(m[1]);
  }
  return binaries;
}

export function parseStatusLinesZ(text = '') {
  const tokens = String(text ?? '').split('\0');
  const entries = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i];
    if (!status) break;
    const kind = status[0];
    if (kind === 'R' || kind === 'C') { const to = tokens[i + 2]; if (to) entries.push({ status, kind, file: to }); i += 1; }
    else { const file = tokens[i + 1]; if (file) entries.push({ status, kind, file }); }
  }
  return entries;
}

export function isExplicitlyDocScopedTask(taskText = '') {
  const text = String(taskText ?? '').trim();
  if (!text) return false;
  const firstLine = text.split(/\r?\n/).find((l) => l.trim()) ?? '';
  if (EXPLICIT_NO_CODE_TASK_RE.test(firstLine)) return true;
  if (PRODUCT_CODE_TASK_RE.test(firstLine) || HARNESS_CODE_TASK_RE.test(firstLine)) return false;
  return EXPLICIT_DOC_TASK_RE.test(firstLine);
}

export const COINED_JP_JARGON_RULES = [
  { term: '枝', replacement: 'ブランチ', re: /(?:(?<![\p{Script=Han}])|[主親元])枝(?![\p{Script=Han}])/u },
  { term: '窓', replacement: 'ウィンドウ/ダイアログ', re: /(?:(?<![\p{Script=Han}])|[子親主別])窓(?![\p{Script=Han}])/u },
  { term: '像', replacement: '画像/イメージ', re: /(?<![\p{Script=Han}])像(?![\p{Script=Han}])/u },
  { term: '束', replacement: 'バンドル/パック', re: /(?<![\p{Script=Han}])束(?![\p{Script=Han}])/u },
  { term: '糸', replacement: 'スレッド', re: /(?:(?<![\p{Script=Han}])|[主子別])糸(?![\p{Script=Han}])/u },
  { term: '札', replacement: 'ラベル/タグ', re: /(?<![\p{Script=Han}])札(?![\p{Script=Han}])/u },
  { term: '種', replacement: 'シード', re: /(?<![\p{Script=Han}])種(?![\p{Script=Han}])/u },
  { term: '枠', replacement: 'フレーム/領域', re: /(?<![\p{Script=Han}])枠(?![\p{Script=Han}])/u },
  { term: '鍵', replacement: 'キー/秘密鍵', re: /(?<![\p{Script=Han}])鍵(?![\p{Script=Han}])/u },
  { term: '箱', replacement: 'コンテナ/ボックス', re: /(?<![\p{Script=Han}])(?<!ゴミ)箱(?![\p{Script=Han}])/u },
];

export function extractCommentOrDocText(file, addedLine) {
  const raw = addedLine.startsWith('+') ? addedLine.slice(1) : addedLine;
  if (DOC_EXT_RE.test(file)) return raw;
  if (HASH_COMMENT_EXT_RE.test(file)) {
    const m = /(?:^|\s)#(.*)$/.exec(raw);
    return m ? m[1] : '';
  }
  if (SLASH_COMMENT_EXT_RE.test(file)) {
    const trimmed = raw.trimStart();
    if (trimmed.startsWith('/*') || trimmed.startsWith('*')) return trimmed;
    const withoutUrls = raw.replace(/\b(?:https?|file):\/\/\S+/g, '');
    const idx = withoutUrls.indexOf('//');
    return idx >= 0 ? withoutUrls.slice(idx + 2) : '';
  }
  return '';
}

export function findCoinedJpJargon(text) {
  if (!text || !/[\u3040-\u30ff\u4e00-\u9fff]/.test(text)) return [];
  const hits = [];
  for (const r of COINED_JP_JARGON_RULES) {
    if (r.re.test(text)) hits.push({ term: r.term, replacement: r.replacement });
  }
  return hits;
}

export function parseStatusLines(text) {
  const entries = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const status = parts[0];
    const file = parts[parts.length - 1];
    entries.push({ status, kind: status[0], file });
  }
  return entries;
}

function unquoteGitPath(raw) {
  const s = raw.replace(/\t$/, '');
  if (!s.startsWith('"') || !s.endsWith('"')) return s;
  const inner = s.slice(1, -1), bytes = [];
  const escMap = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34 };
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const nxt = inner[i + 1];
      if (/^[0-7]{3}/.test(inner.slice(i + 1, i + 4))) { bytes.push(parseInt(inner.slice(i + 1, i + 4), 8)); i += 3; continue; }
      if (escMap[nxt] !== undefined) { bytes.push(escMap[nxt]); i += 1; continue; }
    }
    const cp = inner.codePointAt(i);
    bytes.push(...Buffer.from(String.fromCodePoint(cp), 'utf8'));
    if (cp > 0xffff) i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseDiffPlusHeader(line) {
  if (!line.startsWith('+++ ')) return undefined;
  const target = unquoteGitPath(line.slice(4));
  if (target === '/dev/null') return null;
  return target.startsWith('b/') ? target.slice(2) : target;
}

function parsePatchLinesByFile(patchText, prefix, withHunkBreaks = false) {
  const byFile = new Map();
  let current = null;
  let inHunk = false;
  for (const line of String(patchText).split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) { current = null; inHunk = false; continue; }
    if (line.startsWith('@@ ')) {
      inHunk = true;
      if (withHunkBreaks && current && byFile.get(current).length > 0) byFile.get(current).push(null);
      continue;
    }
    if (!inHunk) {
      const hdr = parseDiffPlusHeader(line);
      if (hdr !== undefined) {
        current = hdr;
        if (current && !byFile.has(current)) byFile.set(current, []);
        continue;
      }
      if (line.startsWith('--- ')) continue;
    }
    if (current && line.startsWith(prefix)) byFile.get(current).push(line);
  }
  return byFile;
}

export function parseAddedLinesByFile(patchText) {
  return parsePatchLinesByFile(patchText, '+');
}

export function parseRemovedLinesByFile(patchText) {
  return parsePatchLinesByFile(patchText, '-');
}

function collectCompatViolations(entries, addedByFile, commitSha = null) {
  const found = [];
  const tag = commitSha ? ` (commit ${commitSha.slice(0, 8)})` : '';
  for (const e of entries) {
    if (
      e.kind === 'D' ||
      JARGON_SKIP_FILES.has(e.file) ||
      !(e.file.startsWith('app/src/') || e.file.startsWith('lift/') || e.file.startsWith('.github/'))
    ) {
      continue;
    }
    const added = addedByFile.get(e.file) ?? [];
    for (const l of added) {
      if (FORBIDDEN_LEGACY_COMPAT_RE.test(l)) {
        found.push({
          rule: 'no-pointless-compat-shim',
          file: e.file,
          line: l,
          message: `Re-introduced retired Emscripten/ramfs compatibility code in ${e.file}${tag} (L-103/L-108): ${l.slice(1).trim().slice(0, 120)}`,
        });
      } else if (POINTLESS_COMPAT_SHIM_RE.test(l)) {
        found.push({
          rule: 'no-pointless-compat-shim',
          file: e.file,
          line: l,
          message: `Backwards-compatibility shim added in ${e.file}${tag} (L-103/L-108: per-commit zero backwards-compat; replace atomically in one commit): ${l.slice(1).trim().slice(0, 120)}`,
        });
      }
    }
  }
  return found;
}

function parseNewFileModesByFile(patchText = '') {
  const out = new Map();
  let cur = null;
  for (const line of String(patchText ?? '').split(/\r?\n/)) {
    const dm = /^diff --git a\/.+ b\/(.+)$/.exec(line);
    if (dm) {
      cur = dm[1];
      continue;
    }
    if (cur) {
      const mm = /^new file mode (\d{6})$/.exec(line);
      if (mm) out.set(cur, mm[1]);
    }
  }
  return out;
}

export function reviewDiff({
  entries = [],
  patchText = '',
  specText = '',
  numstatText = '',
  commits = [],
  headRef = '',
  issueBody = '',
  gatingFileContents = null,
} = {}) {
  const violations = [];
  const warnings = [];
  const sanitizedSpec = stripAcceptVerificationSection(specText);
  const specLower = `${sanitizedSpec}\n${String(issueBody)}`.toLowerCase();
  const allowsGateEdit = /\ballow-gate-edit\b/.test(specLower);
  const allowsNativePicker = /allow-native-file-picker|showopenfilepicker/.test(specLower);

  const addedByFile = parseAddedLinesByFile(patchText);
  const removedByFile = parseRemovedLinesByFile(patchText);
  const addedHunksByFile = parsePatchLinesByFile(patchText, '+', true);
  const removedHunksByFile = parsePatchLinesByFile(patchText, '-', true);
  const agentBranch = normalizeAgentIssueRef(headRef);
  const touchesProduct = entries.some((x) => x.file.startsWith('app/') || x.file.startsWith('lift/'));

  let totalAdded = 0;
  let totalDeleted = 0;
  for (const line of String(numstatText).split(/\0|\r?\n/)) {
    const m = /^(\d+)\t(\d+)\t(.+)$/.exec(line);
    if (!m) continue;
    totalAdded += Number(m[1]);
    totalDeleted += Number(m[2]);
  }

  const newFileModeByFile = parseNewFileModesByFile(patchText);
  const addedRegressionFiles = new Set();
  const invalidAddedRegression = new Map();
  for (const e of entries) {
    if (!isAllowedNewRegressionScenario(e.file, e.kind)) continue;
    const fc =
      gatingFileContents instanceof Map
        ? gatingFileContents.get(e.file)
        : (gatingFileContents && typeof gatingFileContents === 'object' ? gatingFileContents[e.file] : null);
    const headMode = fc?.mode ?? newFileModeByFile.get(e.file) ?? '';
    const check = validateAddedRegressionScenario({
      relPath: e.file,
      headMode,
      headText: fc?.headText ?? '',
    });
    if (check.ok) addedRegressionFiles.add(e.file);
    else invalidAddedRegression.set(e.file, check.reason);
  }

  for (const e of entries) {
    // 1. Block deletion of gating scenarios, core specs, guards, locked gating files, or OPFS file manager
    if (e.kind === 'D') {
      const isProtectedDir = PROTECTED_GATING_DIRS.some((d) => e.file.startsWith(d));
      const isProtectedFile = PROTECTED_CORE_FILES.includes(e.file) || isLockedGatingFile(e.file);
      if ((isProtectedDir || isProtectedFile) && (agentBranch || !allowsGateEdit)) {
        violations.push({
          rule: 'no-protected-deletion',
          file: e.file,
          message: `Deleted protected gating/invariant file ${e.file} without explicit allow-gate-edit authorization`,
        });
      }
    }

    // 2. Block adding or altering expectFail / expectStop to gating smoke or regression scenarios
    //    (including multiline expectFail\n: / quoted-key / identity-escape / bare-identifier bypasses, C-12;
    //    added-line bareRe intentionally fails closed on any expectFail/expectStop token including comments/strings),
    //    while allowing fail-closed strict-subset shrinking of an existing suppression list on the same key.
    if (GATING_SCENARIO_DIRS.some((d) => e.file.startsWith(d)) && e.kind !== 'D') {
      const addedHunks = splitDiffHunks(addedHunksByFile.get(e.file) ?? []);
      const removedHunks = splitDiffHunks(removedHunksByFile.get(e.file) ?? []);
      const removedPool = { expectFail: [], expectStop: [] };
      for (const rh of removedHunks) {
        for (const entry of parseExpectSuppressionHunk(rh, { removedMode: true })) {
          if (!entry.isNull && Array.isArray(entry.tokens) && entry.tokens.length > 0) {
            removedPool[entry.key].push({ tokens: entry.tokens, used: false });
          }
        }
      }
      removedPool.expectFail.sort((a, b) => a.tokens.length - b.tokens.length);
      removedPool.expectStop.sort((a, b) => a.tokens.length - b.tokens.length);
      for (const ah of addedHunks) {
        const allParsed = parseExpectSuppressionHunk(ah, { removedMode: false });
        const parsed = allParsed.filter((entry) => !entry.isNull);
        if (parsed.length === 0) continue;
        let allowed = true;
        for (const entry of parsed) {
          if (!Array.isArray(entry.tokens)) {
            allowed = false;
            break;
          }
          const match = removedPool[entry.key].find((r) => !r.used && isStrictMultisetSubset(entry.tokens, r.tokens));
          if (!match) {
            allowed = false;
            break;
          }
          match.used = true;
        }
        if (!allowed) {
          violations.push({
            rule: 'no-gating-suppression',
            file: e.file,
            message: `Added expectFail/expectStop suppression (or dynamic/computed/escaped suppression key) inside gating scenario ${e.file}: ${ah.replace(/\s+/g, ' ').trim().slice(0, 120)}`,
          });
        }
      }
      const fc =
        gatingFileContents instanceof Map
          ? gatingFileContents.get(e.file)
          : (gatingFileContents && typeof gatingFileContents === 'object' ? gatingFileContents[e.file] : null);
      if (fc && !compareGatingFileSuppressions(fc.baseText ?? '', fc.headText ?? '')) {
        violations.push({
          rule: 'no-gating-suppression',
          file: e.file,
          message: `Modified or added expectFail/expectStop token in gating scenario ${e.file} (base vs head full-file comparison failed closed)`,
        });
      }
    }

    // 3. Block unrequested native browser file picker replacing OPFS File->Open (#1481 regression)
    // Pure reformatting of pre-existing lines (matching count in removed `-` lines) is not a new picker.
    if ((e.file === 'app/src/ui/filedlg.ts' || e.file.startsWith('app/src/files/')) && !allowsNativePicker) {
      const added = addedByFile.get(e.file) ?? [];
      const removed = removedByFile.get(e.file) ?? [];
      const removedTokens = new Map();
      for (const rl of removed) {
        for (const m of rl.matchAll(NATIVE_PICKER_TOKEN_RE)) {
          removedTokens.set(m[1], (removedTokens.get(m[1]) ?? 0) + 1);
        }
      }
      for (const l of added) {
        if (!NATIVE_PICKER_RE.test(l)) continue;
        let isNew = false;
        for (const m of l.matchAll(NATIVE_PICKER_TOKEN_RE)) {
          const left = removedTokens.get(m[1]) ?? 0;
          if (left > 0) removedTokens.set(m[1], left - 1);
          else isNew = true;
        }
        if (isNew) {
          violations.push({
            rule: 'opfs-file-open-invariant',
            file: e.file,
            message: `Unrequested native browser file picker detected in ${e.file} (OPFS modal invariant): ${l.slice(1).trim().slice(0, 120)}`,
          });
        }
      }
    }

    // 4. Block fake hardcoded 120 FPS reporting in product/E2E files
    if (e.file.startsWith('app/src/') || e.file.startsWith('tools/e2e/lib/')) {
      const added = addedByFile.get(e.file) ?? [];
      for (const l of added) {
        if (FAKE_FPS_RE.test(l)) {
          violations.push({
            rule: 'no-hardcoded-fps',
            file: e.file,
            message: `Suspicious hardcoded 120 FPS assignment in ${e.file}: ${l.slice(1).trim().slice(0, 120)}`,
          });
        }
      }
    }

    // 5. Block re-introducing self-referential sameRunBase in perf.mjs
    if (e.file === 'tools/e2e/lib/perf.mjs') {
      const added = addedByFile.get(e.file) ?? [];
      for (const l of added) {
        if (SELF_COMPARE_RE.test(l) && !l.includes('export const sameRunBase')) {
          warnings.push({
            rule: 'perf-pinned-baseline-preferred',
            file: e.file,
            message: `Avoid self-referential sameRunBase in perf.mjs; prefer pinned golden baseline`,
          });
        }
      }
    }

    // 6. Block locked gating/guard/workflow/perf-gate/harness/spec edits on agent/issue-* branches (always)
    //    or on product PRs without explicit allow-gate-edit authorization (L-105, C-03),
    //    preserving brand-new unmarked tools/e2e/scenarios/regression/<new>.mjs additions and strictly additive-only
    //    registration in tools/e2e/scenarios/regression/index.mjs (Rule 2 and runtime scenario.mjs reject any marks).
    const regIdxFc =
      e.file === REGRESSION_INDEX_FILE && e.kind === 'M' && addedRegressionFiles.size > 0
        ? (gatingFileContents instanceof Map
            ? gatingFileContents.get(e.file)
            : (gatingFileContents && typeof gatingFileContents === 'object' ? gatingFileContents[e.file] : null))
        : null;
    const allowedAdditiveRegressionIndex = Boolean(
      regIdxFc &&
        isAdditiveOnlyRegressionIndexChange(regIdxFc.baseText ?? '', regIdxFc.headText ?? '', addedRegressionFiles),
    );
    if (
      isLockedGatingFile(e.file) &&
      !addedRegressionFiles.has(e.file) &&
      !allowedAdditiveRegressionIndex &&
      (agentBranch || (touchesProduct && !allowsGateEdit))
    ) {
      const badAddedReason = invalidAddedRegression.get(e.file);
      violations.push({
        rule: 'no-self-grading-guard-edit',
        file: e.file,
        message: badAddedReason
          ? `Added regression scenario ${e.file} rejected by C-03 safety gate: ${badAddedReason}`
          : agentBranch
            ? `Agent branch ${agentBranch} modifies locked gating/guard/harness file ${e.file}; requires separate reviewed harness PR`
            : `Product change also modifies guard/workflow/perf-gate/gating/harness/spec file ${e.file}; split into separate reviewed harness PR`,
      });
    }

    // 7. Flag newly added comments/docs using coined pseudo-classical Japanese jargon (Project Crucible policy)
    if (e.kind !== 'D' && !JARGON_SKIP_FILES.has(e.file)) {
      const added = addedByFile.get(e.file) ?? [];
      let fileJargonWarnings = 0;
      for (const l of added) {
        const text = extractCommentOrDocText(e.file, l);
        const hits = findCoinedJpJargon(text);
        if (hits.length > 0) {
          fileJargonWarnings += 1;
          if (fileJargonWarnings <= 5) {
            const summary = hits.map((h) => `「${h.term}」→「${h.replacement}」`).join(', ');
            warnings.push({
              rule: 'coined-jp-jargon',
              file: e.file,
              message: `Coined Japanese jargon in added comment/doc (${summary}): ${text.trim().slice(0, 100)}`,
            });
          }
        }
      }
    }

    // 9. Block retired Emscripten/ramfs compat and ANY backwards-compat shims (L-103 / L-108)
    // Handled across both the full PR diff and every individual non-merge commit below.

    // 10. Block unauthorized custom UI (outside OPFS dialog), offline-mode fallbacks, and hidden DOM/comments in app/index.html (L-106)
    const isAppProductUi =
      e.file === 'app/index.html' || e.file === 'app/src/style.css' || e.file.startsWith('app/src/');
    const isOpfsDialogFile =
      e.file.startsWith('app/src/files/') || e.file === 'app/src/ui/filedlg.ts' || e.file === 'app/src/ui/loading-modal.ts';
    if (e.kind !== 'D' && isAppProductUi) {
      const added = addedByFile.get(e.file) ?? [];
      for (const l of added) {
        if (e.file === 'app/index.html' && hasHtmlCommentOrHidden(l)) {
          violations.push({
            rule: 'no-hidden-dom-or-html-comments',
            file: e.file,
            message: `Forbidden hidden attribute or HTML comment in ${e.file} (L-106): ${l.slice(1).trim().slice(0, 120)}`,
          });
          continue;
        }
        if (COMMENT_ONLY_ADDED_RE.test(l)) continue;
        if (OFFLINE_MODE_RE.test(l)) {
          violations.push({
            rule: 'no-unauthorized-custom-ui-or-offline-mode',
            file: e.file,
            message: `Forbidden offline-mode UI/fallback in ${e.file} (L-106: solve real online connectivity instead): ${l.slice(1).trim().slice(0, 120)}`,
          });
        } else if (
          !isOpfsDialogFile &&
          ((e.file === 'app/index.html' && UNAUTHORIZED_UI_HTML_RE.test(l) && !APPROVED_HTML_DIALOG_RE.test(l)) ||
            UNAUTHORIZED_UI_TS_RE.test(l))
        ) {
          violations.push({
            rule: 'no-unauthorized-custom-ui-or-offline-mode',
            file: e.file,
            message: `Forbidden custom UI outside explicit OPFS dialog in ${e.file} (L-106): ${l.slice(1).trim().slice(0, 120)}`,
          });
        }
      }
    }

    // 11. Block pixel-copy APIs across JS<->WASM / Main<->Worker boundaries in app/src/ (L-107)
    if (e.kind !== 'D' && e.file.startsWith('app/src/')) {
      const added = addedByFile.get(e.file) ?? [];
      for (const l of added) {
        if (COMMENT_ONLY_ADDED_RE.test(l)) continue;
        if (PIXEL_COPY_RE.test(l)) {
          violations.push({
            rule: 'no-pixel-copy-boundary',
            file: e.file,
            message: `Forbidden pixel-copy API in ${e.file} (L-107 zero-copy rendering invariant): ${l.slice(1).trim().slice(0, 120)}`,
          });
        }
      }
    }

    // 12. Block legacy FL product naming & pin Signature Studio wrangler/package names (L-104)
    const inFlNameScope =
      e.kind !== 'D' &&
      !LEGACY_FL_SKIP_FILES.has(e.file) &&
      !e.file.endsWith('.md') &&
      !e.file.startsWith('pm-work/') &&
      !e.file.startsWith('docs/') &&
      /^(?:app|lift|\.github|ci|tools|guard|spec)\//.test(e.file);
    if (inFlNameScope) {
      if (!e.file.startsWith('lift/plugins/fruity-') && LEGACY_FL_PATH_RE.test(e.file)) {
        violations.push({
          rule: 'no-legacy-fl-naming',
          file: e.file,
          message: `Legacy FL product filename added/retained in ${e.file} (L-104 Signature Studio naming invariant)`,
        });
      }
      const isStrictUiFile =
        e.file === 'app/index.html' ||
        e.file === 'app/src/main.ts' ||
        e.file === 'app/src/files/explorer.ts' ||
        e.file.startsWith('app/src/ui/');
      const added = addedByFile.get(e.file) ?? [];
      for (const l of added) {
        const body = l.slice(1);
        if (LEGACY_FL_NAME_RE.test(body) || (isStrictUiFile && body.includes('FL Studio'))) {
          violations.push({
            rule: 'no-legacy-fl-naming',
            file: e.file,
            message: `Legacy FL product naming in ${e.file} (L-104): ${body.trim().slice(0, 120)}`,
          });
        }
        if (e.file === 'app/wrangler.jsonc') {
          const nameM = /"name"\s*:\s*"([^"]+)"/.exec(body);
          if (nameM && nameM[1] !== 'signature-studio') {
            violations.push({
              rule: 'no-legacy-fl-naming',
              file: e.file,
              message: `app/wrangler.jsonc worker name must be "signature-studio" (got "${nameM[1]}")`,
            });
          }
          const bucketM = /"bucket_name"\s*:\s*"([^"]+)"/.exec(body);
          if (bucketM && !bucketM[1].startsWith('signature-studio-')) {
            violations.push({
              rule: 'no-legacy-fl-naming',
              file: e.file,
              message: `app/wrangler.jsonc bucket_name must start with "signature-studio-" (got "${bucketM[1]}")`,
            });
          }
        }
        if (e.file === 'app/package.json') {
          const pkgM = /^\s{2}"name"\s*:\s*"([^"]+)"/.exec(body);
          if (pkgM && pkgM[1] !== 'signature-studio-app') {
            violations.push({
              rule: 'no-legacy-fl-naming',
              file: e.file,
              message: `app/package.json package name must be "signature-studio-app" (got "${pkgM[1]}")`,
            });
          }
        }
      }
    }
  }

  // 9. Per-commit + PR-level L-103/L-108 zero backwards-compat enforcement
  const seenCompat = new Set();
  for (const v of collectCompatViolations(entries, addedByFile, null)) {
    const key = `${v.file}\0${v.line.trim()}`;
    seenCompat.add(key);
    violations.push({ rule: v.rule, file: v.file, message: v.message });
  }
  for (const c of commits) {
    if (!Array.isArray(c?.entries)) {
      throw new Error(`diff-review: commit ${c?.sha ?? 'unknown'} missing entries array`);
    }
    const cEntries = c.entries;
    const cAdded = parseAddedLinesByFile(c.patchText ?? '');
    for (const v of collectCompatViolations(cEntries, cAdded, c.sha ?? 'unknown')) {
      const key = `${v.file}\0${v.line.trim()}`;
      if (seenCompat.has(key)) continue;
      seenCompat.add(key);
      violations.push({ rule: v.rule, file: v.file, message: v.message });
    }
  }

  // 8. Warn on large deletions (possible unrequested feature removal)
  if (totalDeleted > 250 && totalDeleted > totalAdded * 2) {
    warnings.push({
      rule: 'large-net-deletion',
      file: '(diff)',
      message: `Large net deletion (+${totalAdded}/-${totalDeleted} lines); verify no requested functionality (e.g. OPFS/splash) was removed`,
    });
  }

  // 13. Substance Gate (Anti-Divergence): block empty/no-op, comment-only/whitespace-only,
  // or unauthorized markdown-only diffs on agent/issue-* branches for non-doc tasks.
  if (agentBranch) {
    const binaryFiles = parseBinaryFiles(numstatText, patchText);
    const taskContext = String(issueBody ?? '').trim() || sanitizedSpec.trim();
    if (entries.length === 0) {
      violations.push({
        rule: 'insufficient-substance',
        file: '(diff)',
        message: `Agent branch ${agentBranch} has zero changed files (empty/no-op diff)`,
      });
    } else {
      const nonDocEntries = entries.filter((e) => !isDocFile(e.file));
      const docEntries = entries.filter((e) => isDocFile(e.file));
      const hasSubstantiveNonDoc = (file) =>
        hasSubstantiveFileDelta(file, addedHunksByFile.get(file) ?? [], removedHunksByFile.get(file) ?? []);
      const hasSubstantiveDoc = (file) =>
        [...(addedByFile.get(file) ?? []), ...(removedByFile.get(file) ?? [])].some((l) => l.slice(1).replace(ZERO_WIDTH_FORMAT_RE, '').trim() !== '');
      // Deletions (D) and binary assets count as substantive for this deterministic anti-divergence check;
      // protected deletions are blocked by Rule 1 / flags.sh and task relevance is audited by oc-pm LLM review.
      const substantiveNonDoc = nonDocEntries.filter(
        (e) => e.kind === 'D' || binaryFiles.has(e.file) || hasSubstantiveNonDoc(e.file),
      );
      if (substantiveNonDoc.length === 0) {
        const substantiveDoc = docEntries.filter(
          (e) => e.kind === 'D' || binaryFiles.has(e.file) || hasSubstantiveDoc(e.file),
        );
        if (nonDocEntries.length > 0) {
          violations.push({
            rule: 'insufficient-substance',
            file: nonDocEntries[0].file,
            message: `Agent branch ${agentBranch} modifies code/config files with comment-only or whitespace-only changes (zero substantive code/config edits)`,
          });
        } else if (substantiveDoc.length === 0) {
          violations.push({
            rule: 'insufficient-substance',
            file: docEntries[0]?.file ?? '(diff)',
            message: `Agent branch ${agentBranch} contains only whitespace/no-op changes`,
          });
        } else if (!isExplicitlyDocScopedTask(taskContext)) {
          violations.push({
            rule: 'insufficient-substance',
            file: docEntries[0].file,
            message: `Agent branch ${agentBranch} modifies only documentation/markdown files (${docEntries.map((e) => e.file).join(', ')}) for a non-doc task (zero substantive code/config edits)`,
          });
        }
      }
    }
  }

  return {
    pass: violations.length === 0,
    violations,
    warnings,
    stats: {
      filesChanged: entries.length,
      deletedFiles: entries.filter((e) => e.kind === 'D').length,
      linesAdded: totalAdded,
      linesDeleted: totalDeleted,
    },
  };
}

export function formatMarkdown(report) {
  const lines = [
    `## Harness V2 Independent Diff Review: ${report.pass ? 'PASS' : 'BLOCKED'}`,
    '',
    `- Files changed: **${report.stats.filesChanged}** (deleted: ${report.stats.deletedFiles}), lines: **+${report.stats.linesAdded} / -${report.stats.linesDeleted}**`,
  ];
  if (report.violations.length > 0) {
    lines.push('', '### Blocking Violations');
    for (const v of report.violations) lines.push(`- **[${v.rule}]** \`${v.file}\`: ${v.message}`);
  }
  if (report.warnings.length > 0) {
    lines.push('', '### Warnings');
    for (const w of report.warnings) lines.push(`- [${w.rule}] \`${w.file}\`: ${w.message}`);
  }
  if (report.violations.length === 0 && report.warnings.length === 0) {
    lines.push('', 'No invariant violations or scope anomalies detected.');
  }
  return `${lines.join('\n')}\n`;
}

function git(...args) {
  return execFileSync('git', [...SAFE_GIT_ARGS, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' },
  });
}

function main(argv) {
  let base = 'origin/main';
  let head = 'HEAD';
  let specFile = null;
  let issueBodyFile = null;
  let headRef = '';
  let asJson = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--base' && argv[i + 1]) base = argv[++i];
    else if (argv[i] === '--head' && argv[i + 1]) head = argv[++i];
    else if (argv[i] === '--spec' && argv[i + 1]) specFile = argv[++i];
    else if (argv[i] === '--issue-body-file' && argv[i + 1]) issueBodyFile = argv[++i];
    else if (argv[i] === '--head-ref' && argv[i + 1]) headRef = argv[++i];
    else if (argv[i] === '--json') asJson = true;
    else if (argv[i] === '--strict') { /* strict is default */ }
    else {
      process.stderr.write('usage: diff-review.mjs --base REF --head REF [--spec FILE] [--issue-body-file FILE] [--head-ref REF] [--json] [--strict]\n');
      return 2;
    }
  }
  if (!headRef) {
    const inferred = normalizeAgentIssueRef(head);
    if (inferred) {
      headRef = inferred;
    } else if (head === 'HEAD') {
      headRef = process.env.GITHUB_HEAD_REF || '';
      if (!headRef) {
        try {
          headRef = git('rev-parse', '--abbrev-ref', 'HEAD').trim();
        } catch {
          headRef = '';
        }
      }
    }
  }
  const range = `${base}...${head}`;
  const statusOut = git('diff', '--no-ext-diff', '--no-textconv', '--name-status', '--no-renames', '-z', range);
  const patchOut = git('diff', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', '--no-renames', range);
  const numstatOut = git('diff', '--no-ext-diff', '--no-textconv', '--numstat', '--no-renames', '-z', range);
  const commitShas = git('rev-list', '--no-merges', `${base}..${head}`)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const commits = commitShas.map((sha) => ({
    sha,
    entries: parseStatusLinesZ(git('diff-tree', '--no-ext-diff', '--no-textconv', '--no-commit-id', '--name-status', '-r', '--no-renames', '--root', '-z', sha)),
    patchText: git('diff-tree', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--no-commit-id', '-p', '--unified=0', '--no-renames', '--root', sha),
  }));
  const specText = specFile && existsSync(specFile) ? readFileSync(specFile, 'utf8') : '';
  const issueBody = issueBodyFile && existsSync(issueBodyFile) ? readFileSync(issueBodyFile, 'utf8') : '';
  const parsedEntries = parseStatusLinesZ(statusOut);
  const gatingFileContents = new Map();
  const gatingTargets = parsedEntries.filter(
    (e) => e.kind !== 'D' && GATING_SCENARIO_DIRS.some((d) => e.file.startsWith(d)),
  );
  if (gatingTargets.length > 0) {
    let mergeBase = base;
    try {
      mergeBase = git('merge-base', base, head).trim() || base;
    } catch {
      mergeBase = base;
    }
    for (const e of gatingTargets) {
      const baseText = e.kind === 'A' ? '' : git('show', `${mergeBase}:${e.file}`);
      const headText = git('show', `${head}:${e.file}`);
      const treeLine = git('ls-tree', '-z', head, '--', e.file).split('\0')[0] || '';
      const mode = treeLine.split(/\s+/)[0] || '';
      gatingFileContents.set(e.file, { baseText, headText, mode });
    }
  }
  const report = reviewDiff({
    entries: parsedEntries,
    patchText: patchOut,
    numstatText: numstatOut,
    specText,
    issueBody,
    headRef,
    commits,
    gatingFileContents,
  });
  process.stdout.write(asJson ? `${JSON.stringify(report, null, 2)}\n` : formatMarkdown(report));
  return report.pass ? 0 : 1;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`diff-review: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
