// tools/harness-v2/constants.mjs : Shared bot, trusted operator identities, and OpenCode model-ref validation across Harness V2 and select-targets.
import path from 'node:path';

export const BRIDGE_BOT_LOGIN = 'oc-bridge-for-signature-studio[bot]';
export const WORKER_BOT_LOGIN = 'oc-worker-for-signature-studio[bot]';
export const REVIEW_BOT_LOGIN = 'oc-pm-for-signature-studio[bot]';
export const DEPENDABOT_LOGIN = 'dependabot[bot]';
export const TRUSTED_OPERATOR_LOGINS = new Set(['pycabbage']);
export const MODEL_REF_RE = /^[^\u0000-\u001f\u007f\s/#]+\/[^\u0000-\u001f\u007f\s#]+(?:#[^\u0000-\u001f\u007f\s#]+)?$/;

export function isValidModelRef(model) {
  return typeof model === 'string' && MODEL_REF_RE.test(model);
}

// C-03: Single source of truth for locked gating & harness paths across diff-review.mjs,
// auto-merge-gate.mjs, guard/judge.sh, and pm-triage.mjs. Locks gating smoke/regression suites,
// E2E runner/judges/helpers/tests, boot-check/smoke/perf-gate/ab/plugin-run judges, all static ESM
// transitive non-app/ imports of locked gating modules and tools/e2e/test/** (verified by automated
// closure spec; dynamic reads in coverage/own-page/dpr-declared/plugin-marks/delivery-tests tests and
// child-process edges such as extract-resources.sh -> tools/installer-extract.mjs stay intentionally
// unlocked for agent E2E coverage and L-127), guards, workflows/actions, and harness specs while
// leaving non-locked scenarios across the 13 non-gating E2E areas, tools/e2e/features/, and
// non-harness specs agent-editable. On worker branches, brand-new regular-file (100644) unmarked
// tools/e2e/scenarios/regression/<new>.mjs files (importing only ./common.mjs, locked ../../lib/*.mjs,
// or safe node:* built-ins, with inline `export default { ... }`) plus strictly additive-only
// registration in tools/e2e/scenarios/regression/index.mjs remain runnable for local accept (runtime
// scenario.mjs checkGatingMarks rejects 'new' and all non-null marks), while auto-merge-gate.mjs holds
// ANY PR touching tools/e2e/scenarios/regression/ for human merge so unexecuted new scenarios never
// auto-merge before running on main.
export const LOCKED_GATING_PREFIXES = Object.freeze([
  'guard/',
  '.github/workflows/',
  '.github/actions/',
  '.opencode/',
  'pm-work/project-bridge/',
  'tools/harness-v2/',
  'tools/perf-gate/',
  'tools/boot-check/',
  'tools/smoke/',
  'tools/e2e/scenarios/smoke/',
  'tools/e2e/scenarios/regression/',
  'tools/e2e/scenarios/delivery/',
  'tools/e2e/scenarios/page/',
  'tools/e2e/lib/',
  'tools/e2e/test/',
]);
export const LOCKED_GATING_EXACT_FILES = Object.freeze([
  'AGENTS.md',
  'pm-work/AGENTS.md',
  'pm-work/ledger/instructions.tsv',
  'tools/task-accept.mjs',
  'lefthook.yml',
  'tools/place-plugin-dlls.mjs',
  'tools/select-targets.mjs',
  'tools/plugin-run/run.mjs',
  'tools/plugin-run/flp.mjs',
  'tools/p3-audio-probe/waveform.mjs',
  'tools/e2e/run.mjs',
  'tools/e2e/judge.jq',
  'tools/e2e/judge-coverage.jq',
  'tools/e2e/coverage.mjs',
  'tools/e2e/scenarios/plugins/_generate.mjs',
  'tools/ab/gates.mjs',
]);
const LOCKED_GATING_EXACT_SET = new Set(LOCKED_GATING_EXACT_FILES);
const LOCKED_GATING_PREFIXES_LOWER = LOCKED_GATING_PREFIXES.map((p) => p.toLowerCase());
const LOCKED_GATING_EXACT_LOWER_SET = new Set(LOCKED_GATING_EXACT_FILES.map((p) => p.toLowerCase()));
export const LOCKED_HARNESS_SPEC_RE =
  /^spec\/(?:guard|workflow|harness-v2|perf-gate|boot-bundle|place-plugin-dlls|plugin-run|setup-opencode-bws|ab-[^/]+|project-bridge|hrn[0-9][a-z0-9-]*)\.[^/]+$/;
export const REGRESSION_INDEX_FILE = 'tools/e2e/scenarios/regression/index.mjs';
const NEW_REGRESSION_SCENARIO_RE =
  /^tools\/e2e\/scenarios\/regression\/(?!index\.mjs$|common\.mjs$)[A-Za-z0-9][A-Za-z0-9._-]*\.mjs$/;
const SAFE_REGRESSION_NODE_BUILTIN_RE =
  /^node:(?:assert|buffer|crypto|fs|path|stream|timers|url|util|zlib)(?:\/promises)?$/;
const REGRESSION_IMPORT_LINE_RE =
  /^import\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+['"]\.\/([^/'"\\]+\.mjs)['"];?\s*(?:\/\/.*)?$/;
const REGRESSION_ALLOWED_MARKS_LINE = "export { OPEN_ISSUES as ALLOWED_MARKS } from './common.mjs';";
const REGRESSION_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function isNewRegressionScenarioPath(file = '') {
  return NEW_REGRESSION_SCENARIO_RE.test(String(file ?? '').trim());
}

/** True ONLY for brand-new (Added) regression scenario files (never index.mjs, common.mjs, globs, or edits/deletes). */
export function isAllowedNewRegressionScenario(file = '', status = '') {
  const st = String(status ?? '').trim().toLowerCase();
  return (st === 'a' || st === 'added') && isNewRegressionScenarioPath(file);
}

function stripJsCommentsForGate(src = '') {
  const s = String(src ?? '');
  let code = '';
  let codeNoStr = '';
  let lastCode = '';
  const ctx = ['code'];
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const top = ctx[ctx.length - 1];
    if (top === "'" || top === '"') {
      code += ch;
      if (ch === '\\' && i + 1 < s.length) {
        const nxt = s[++i];
        code += nxt;
        codeNoStr += nxt === '\n' ? '\n' : '  ';
        continue;
      }
      if (ch === '\n' || ch === '\r' || ch === top) {
        codeNoStr += ch;
        ctx.pop();
        lastCode = ch;
      } else {
        codeNoStr += ' ';
      }
      continue;
    }
    if (top === '`') {
      code += ch;
      if (ch === '\\' && i + 1 < s.length) {
        const nxt = s[++i];
        code += nxt;
        codeNoStr += nxt === '\n' ? '\n' : '  ';
        continue;
      }
      if (ch === '`') {
        codeNoStr += ch;
        ctx.pop();
        lastCode = '`';
        continue;
      }
      if (ch === '$' && s[i + 1] === '{') {
        code += '{';
        codeNoStr += '${';
        ctx.push('tpl');
        i += 1;
        lastCode = '{';
        continue;
      }
      codeNoStr += ch === '\n' ? '\n' : ' ';
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      if (end < 0) break;
      const chunk = s.slice(i, end + 2).replace(/[^\n]/g, ' ');
      code += chunk;
      codeNoStr += chunk;
      i = end + 1;
      continue;
    }
    if (ch === '/' && s[i + 1] === '/') {
      const nl = s.indexOf('\n', i + 2);
      if (nl < 0) break;
      code += '\n';
      codeNoStr += '\n';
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
      if (closed) {
        const lit = s.slice(i, r + 1);
        code += lit;
        codeNoStr += `/${' '.repeat(Math.max(0, lit.length - 2))}/`;
        i = r;
        lastCode = '/';
        continue;
      }
    }
    code += ch;
    codeNoStr += ch;
    if (ch === "'" || ch === '"' || ch === '`') { ctx.push(ch); continue; }
    if (ch === '{') { ctx.push('{'); lastCode = '{'; continue; }
    if (ch === '}' && (top === 'tpl' || top === '{')) { ctx.pop(); lastCode = '}'; continue; }
    if (!/\s/.test(ch)) lastCode = ch;
  }
  return { code, codeNoStr };
}

function normalizeEscapesAndLiteralsForGate(src = '') {
  let out = String(src ?? '')
    .replace(/\\\r?\n/g, '')
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (m, hex) => {
      const cp = Number.parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\(\\|[A-Za-z_$])/g, (m, ch) => (ch === '\\' || /[bfnrtv0]/.test(ch) ? m : ch));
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

function stripBlockCommentsLinear(src = '') {
  const s = String(src ?? '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      out += ' ';
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    out += s[i];
    i += 1;
  }
  return out;
}

/** Defense-in-depth fail-closed static content & mode validator for newly added regression scenario files (C-03),
 *  paired with mandatory human merge hold in auto-merge-gate.mjs and runtime mark enforcement in scenario.mjs.
 *  Requires regular git blob mode 100644 (no 120000 symlinks or 100755 executables), restricts static imports strictly
 *  to ./common.mjs, locked ../../lib/*.mjs helpers, or safe node:* built-ins, rejects re-exports, dynamic import(),
 *  require/createRequire/getBuiltinModule, and reflective/dynamic execution escapes (eval/Function/Reflect/Proxy/
 *  globalThis/global/constructor/prototype/process), requires inline `export default { ... }`, and forbids any non-null
 *  expectFail/expectStop suppression. Raw-text checks intentionally inspect comments and strings to fail closed against
 *  comment-stripper or regex-literal tricks. */
export function validateAddedRegressionScenario({ relPath = '', headMode = '', headText = '' } = {}) {
  if (!isNewRegressionScenarioPath(relPath)) {
    return { ok: false, reason: `disallowed regression scenario filename ${JSON.stringify(relPath)}` };
  }
  if (String(headMode ?? '').trim() !== '100644') {
    return { ok: false, reason: `new regression scenario must be a regular 100644 blob (got mode ${JSON.stringify(String(headMode ?? ''))})` };
  }
  if (typeof headText !== 'string' || !headText.trim()) {
    return { ok: false, reason: 'new regression scenario head content is missing or empty' };
  }
  const { code, codeNoStr } = stripJsCommentsForGate(headText);
  const rawNoBlock = stripBlockCommentsLinear(headText);
  const rawNorm = normalizeEscapesAndLiteralsForGate(headText);
  const rawNoBlockNorm = normalizeEscapesAndLiteralsForGate(rawNoBlock);
  const dynImportRe = /\bimport\s*\(/;
  if (dynImportRe.test(headText) || dynImportRe.test(rawNoBlock) || dynImportRe.test(codeNoStr)) {
    return { ok: false, reason: 'dynamic import() is not allowed in new regression scenarios (checked across raw text including comments and strings)' };
  }
  const requireRe = /\b(?:require\s*(?:\(|\/\*)|createRequire\b|getBuiltinModule\b)/;
  if (
    requireRe.test(headText) ||
    requireRe.test(rawNoBlock) ||
    requireRe.test(codeNoStr) ||
    requireRe.test(rawNorm) ||
    requireRe.test(rawNoBlockNorm)
  ) {
    return { ok: false, reason: 'require/createRequire/getBuiltinModule is not allowed in new regression scenarios (checked across raw text including comments and strings)' };
  }
  const dynamicExecRe =
    /\b(?:eval|Function|AsyncFunction|GeneratorFunction|AsyncGeneratorFunction|globalThis|global|Reflect|Proxy|constructor|__proto__|getPrototypeOf|setPrototypeOf|process)\b/;
  if (
    dynamicExecRe.test(headText) ||
    dynamicExecRe.test(rawNoBlock) ||
    dynamicExecRe.test(codeNoStr) ||
    dynamicExecRe.test(rawNorm) ||
    dynamicExecRe.test(rawNoBlockNorm)
  ) {
    return {
      ok: false,
      reason:
        'eval/Function/Reflect/Proxy/globalThis/constructor/process dynamic execution or reflection is not allowed in new regression scenarios (checked across raw text including comments and strings)',
    };
  }
  const reExportRe = /\bexport\s*(?:\*(?:\s*as\s+[A-Za-z_$][A-Za-z0-9_$]*)?|\{[^}]*\})\s*from\s*['"`]/;
  const reExportCommentRe = /\bexport\s*(?:\/\*|\*\s*\/\*|\{[^}]*\}\s*\/\*)/;
  if (
    reExportRe.test(headText) ||
    reExportRe.test(rawNoBlock) ||
    reExportRe.test(codeNoStr) ||
    reExportCommentRe.test(headText)
  ) {
    return { ok: false, reason: 're-export (export ... from) is not allowed in new regression scenarios (checked across raw text including comments and strings)' };
  }
  const rawImportKeywords = (headText.replace(/\bimport\s*\.\s*meta\b/g, '').match(/\bimport\b/g) || []).length;
  const codeImportKeywords = (codeNoStr.replace(/\bimport\s*\.\s*meta\b/g, '').match(/\bimport\b/g) || []).length;
  const totalImportKeywords = Math.max(rawImportKeywords, codeImportKeywords);
  const staticImportRe = /(?:^|[;\n])\s*import\s+(?:(?:[^'"`;]*?\s+from\s+)?(['"])([^'"\n]+)\1)/gm;
  let matchedImports = 0;
  for (const m of code.matchAll(staticImportRe)) {
    matchedImports += 1;
    const spec = m[2];
    if (SAFE_REGRESSION_NODE_BUILTIN_RE.test(spec)) continue;
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const resolved = path.posix.normalize(path.posix.join('tools/e2e/scenarios/regression', spec));
      const allowedLocal =
        resolved === 'tools/e2e/scenarios/regression/common.mjs' ||
        (resolved.startsWith('tools/e2e/lib/') && isLockedGatingPath(resolved));
      if (allowedLocal) continue;
      return {
        ok: false,
        reason: `disallowed import '${spec}' (resolves to ${resolved}); only './common.mjs', locked '../../lib/*.mjs', and safe node:* built-ins are allowed`,
      };
    }
    return { ok: false, reason: `disallowed import '${spec}' in new regression scenario` };
  }
  const matchedCodeNoStrImports = [...codeNoStr.matchAll(staticImportRe)].length;
  if (matchedImports !== totalImportKeywords || matchedCodeNoStrImports !== totalImportKeywords) {
    return {
      ok: false,
      reason: 'unrecognized or non-standard import keyword in new regression scenario (checked across raw text including comments and strings)',
    };
  }
  const defaultExports = codeNoStr.match(/(?:^|[;}\n])\s*export\s+default\b/g) || [];
  if (defaultExports.length !== 1 || !/(?:^|[;}\n])\s*export\s+default\s*\{/.test(codeNoStr)) {
    return { ok: false, reason: 'new regression scenario must default-export an inline object literal (export default { ... })' };
  }
  for (const normSrc of [normalizeEscapesAndLiteralsForGate(code), rawNorm]) {
    const norm = normSrc.replace(/\s+/g, ' ');
    const markRe = /\b(expectFail|expectStop)\b/g;
    let mm;
    while ((mm = markRe.exec(norm)) !== null) {
      const before = norm.slice(0, mm.index).trimEnd();
      const after = norm.slice(mm.index + mm[0].length);
      const isNullProp =
        /[{,]$/.test(before) && /^\s*:\s*null(?=$|[\s,});])/.test(after);
      if (!isNullProp) {
        return { ok: false, reason: `new regression scenario must not declare non-null ${mm[1]} suppression` };
      }
    }
  }
  return { ok: true, reason: '' };
}

function parseRegressionIndexStructure(src = '') {
  if (typeof src !== 'string') return null;
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const imports = new Map();
  const importFiles = new Set();
  const entries = [];
  const seenEntries = new Set();
  let hasAllowedMarks = false;
  let phase = 'imports';
  let needComma = false;

  const parseArrayChunk = (chunk, isClosing) => {
    const trimmed = chunk.trim();
    if (!trimmed) return true;
    if (needComma) return false;
    const rawParts = trimmed.split(',');
    const trailingComma = rawParts[rawParts.length - 1].trim() === '';
    const items = trailingComma ? rawParts.slice(0, -1) : rawParts;
    if (items.length === 0) return false;
    for (const rawItem of items) {
      const id = rawItem.trim();
      if (!REGRESSION_IDENT_RE.test(id) || !imports.has(id) || seenEntries.has(id)) return false;
      seenEntries.add(id);
      entries.push(id);
    }
    needComma = !trailingComma && !isClosing;
    return true;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('//')) continue;
    const codeOnly = rawLine.replace(/\/\/.*$/, '').trim();
    if (codeOnly.includes('/*') || codeOnly.includes('*/')) return null;

    if (phase === 'imports') {
      const imp = REGRESSION_IMPORT_LINE_RE.exec(trimmed);
      if (imp) {
        const [, ident, file] = imp;
        if (hasAllowedMarks || file === 'index.mjs' || file === 'common.mjs' || file.includes('..')) return null;
        if (imports.has(ident) || importFiles.has(file)) return null;
        imports.set(ident, file);
        importFiles.add(file);
        continue;
      }
      if (codeOnly === REGRESSION_ALLOWED_MARKS_LINE) {
        if (hasAllowedMarks) return null;
        hasAllowedMarks = true;
        continue;
      }
      const defOpen = /^export\s+default\s+\[(.*)$/.exec(codeOnly);
      if (defOpen) {
        if (!hasAllowedMarks) return null;
        const rest = defOpen[1];
        const closeIdx = rest.indexOf(']');
        if (closeIdx >= 0) {
          if (!/^;?\s*$/.test(rest.slice(closeIdx + 1))) return null;
          if (!parseArrayChunk(rest.slice(0, closeIdx), true)) return null;
          phase = 'done';
        } else {
          if (!parseArrayChunk(rest, false)) return null;
          phase = 'array';
        }
        continue;
      }
      return null;
    }

    if (phase === 'array') {
      const closeIdx = codeOnly.indexOf(']');
      if (closeIdx >= 0) {
        if (!/^;?\s*$/.test(codeOnly.slice(closeIdx + 1))) return null;
        if (!parseArrayChunk(codeOnly.slice(0, closeIdx), true)) return null;
        phase = 'done';
        continue;
      }
      if (!parseArrayChunk(codeOnly, false)) return null;
      continue;
    }

    return null;
  }

  if (phase !== 'done' || !hasAllowedMarks || imports.size === 0 || entries.length === 0) return null;
  return { imports, entries };
}

/** Fail-closed full-file verifier: true ONLY when tools/e2e/scenarios/regression/index.mjs preserves every base import,
 *  ALLOWED_MARKS re-export, and default-export entry verbatim, and appends ONLY imports/entries for newly Added regression files in the same diff. */
export function isAdditiveOnlyRegressionIndexChange(baseText = '', headText = '', addedRegressionFiles = []) {
  const allowed = new Set(
    [...(addedRegressionFiles ?? [])].map((f) => String(f ?? '').trim()).filter((f) => isNewRegressionScenarioPath(f)),
  );
  if (allowed.size === 0) return false;
  const base = parseRegressionIndexStructure(baseText);
  const head = parseRegressionIndexStructure(headText);
  if (!base || !head) return false;
  for (const [ident, file] of base.imports.entries()) {
    if (head.imports.get(ident) !== file) return false;
  }
  const addedIdents = new Set();
  for (const [ident, file] of head.imports.entries()) {
    if (base.imports.has(ident)) continue;
    const rel = `tools/e2e/scenarios/regression/${file}`;
    if (!allowed.has(rel)) return false;
    addedIdents.add(ident);
  }
  if (addedIdents.size === 0) return false;
  if (head.entries.length !== base.entries.length + addedIdents.size) return false;
  for (let i = 0; i < base.entries.length; i += 1) {
    if (head.entries[i] !== base.entries[i]) return false;
  }
  for (let i = base.entries.length; i < head.entries.length; i += 1) {
    if (!addedIdents.has(head.entries[i])) return false;
  }
  return true;
}

export function isLockedGatingPath(file = '') {
  const f = String(file ?? '').trim();
  return (
    LOCKED_GATING_PREFIXES.some((p) => f.startsWith(p)) ||
    LOCKED_GATING_EXACT_SET.has(f) ||
    LOCKED_HARNESS_SPEC_RE.test(f)
  );
}

/** Case-insensitive path/directory matcher for pm-triage issue text (also catches bare directory references like "guard" or "tools/e2e/lib"). */
export function isLockedGatingTarget(pathStr = '') {
  const raw = String(pathStr ?? '').trim();
  const lower = raw.toLowerCase();
  if (!lower) return false;
  return (
    isLockedGatingPath(raw) ||
    LOCKED_GATING_PREFIXES_LOWER.some((p) => lower.startsWith(p) || lower === p.slice(0, -1)) ||
    LOCKED_GATING_EXACT_LOWER_SET.has(lower) ||
    LOCKED_HARNESS_SPEC_RE.test(lower)
  );
}
