#!/usr/bin/env node
// tools/harness/diff-review.mjs --base REF --head REF [--spec FILE] [--issue-body-file FILE] [--head-ref REF] [--json] [--strict]
// Independent automated Diff-Reviewer Gate for Harness V3:
// Enforces HRN-01 locked paths, C-03 gating suppression/regression safety, TST-12 perf-gate baseline anti-ratchet,
// L-103/L-108 zero backwards-compat per commit, L-104 naming, L-106 no unauthorized custom UI / hidden DOM / offline mode,
// L-107 zero-copy rendering, L-141 no per-target patches, OPFS File->Open invariant, and anti-divergence substance checks.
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
const PROTECTED_CORE_FILES = new Set(['app/src/files/explorer.ts']);
export const PERF_BASELINE_PATH = 'tools/perf-gate/baseline.json';

export function isLockedGatingFile(file = '') {
  return isLockedGatingPath(file);
}

// TST-12: Anti-ratchet validator for tools/perf-gate/baseline.json.
// Rejects any relaxation of calibration scaling (refMs decrease, minScale/maxScale increase, removal),
// cpuScaled flag tampering, upper bounds (absMax*, maxRatio), lower bounds (absMin*, minRatio),
// metric/bound removals, or baseline regressions (higher on lower-is-better, lower on higher-is-better).
export function checkBaselineRatchet(baseObj, headObj) {
  const regressions = [];
  if (!headObj || typeof headObj !== 'object' || Array.isArray(headObj)) {
    return { ok: false, regressions: ['baseline.json must be a valid JSON object'] };
  }
  if (!baseObj || typeof baseObj !== 'object' || Array.isArray(baseObj)) {
    return { ok: true, regressions: [] };
  }

  // Calibration controls cpuScale = clamp(calibMs / refMs, minScale, maxScale) applied to all cpuScaled metrics.
  const baseCal = baseObj.calibration;
  if (baseCal && typeof baseCal === 'object' && !Array.isArray(baseCal)) {
    const headCal = headObj.calibration;
    if (!headCal || typeof headCal !== 'object' || Array.isArray(headCal)) {
      regressions.push('removed calibration section');
    } else {
      if (typeof baseCal.refMs === 'number') {
        if (typeof headCal.refMs !== 'number' || !Number.isFinite(headCal.refMs) || headCal.refMs <= 0) {
          regressions.push(`removed or invalid calibration.refMs (was ${baseCal.refMs})`);
        } else if (headCal.refMs < baseCal.refMs) {
          regressions.push(`lowered calibration.refMs (${baseCal.refMs} -> ${headCal.refMs}, inflates cpuScale)`);
        }
      }
      if (typeof baseCal.maxScale === 'number') {
        if (typeof headCal.maxScale !== 'number' || !Number.isFinite(headCal.maxScale)) {
          regressions.push(`removed or invalid calibration.maxScale (was ${baseCal.maxScale})`);
        } else if (headCal.maxScale > baseCal.maxScale) {
          regressions.push(`raised calibration.maxScale (${baseCal.maxScale} -> ${headCal.maxScale})`);
        }
      }
      if (typeof baseCal.minScale === 'number') {
        if (typeof headCal.minScale !== 'number' || !Number.isFinite(headCal.minScale)) {
          regressions.push(`removed or invalid calibration.minScale (was ${baseCal.minScale})`);
        } else if (headCal.minScale > baseCal.minScale) {
          regressions.push(`raised calibration.minScale (${baseCal.minScale} -> ${headCal.minScale})`);
        }
      }
    }
  }

  const upperKeys = ['absMax', 'absMaxGpu', 'absMaxSw', 'maxRatio'];
  const lowerKeys = ['absMin', 'absMinGpu', 'absMinSw', 'minRatio'];
  const baselineKeys = ['baseline', 'baselineGpu', 'baselineSw'];

  for (const group of ['p1', 'p2', 'p3']) {
    const baseGroup = baseObj[group];
    if (!baseGroup || typeof baseGroup !== 'object') continue;
    const headGroup = headObj[group];
    if (!headGroup || typeof headGroup !== 'object') {
      regressions.push(`removed metric group "${group}"`);
      continue;
    }
    for (const [metric, baseSpec] of Object.entries(baseGroup)) {
      if (!baseSpec || typeof baseSpec !== 'object') continue;
      const headSpec = headGroup[metric];
      if (!headSpec || typeof headSpec !== 'object') {
        regressions.push(`removed perf metric "${group}.${metric}"`);
        continue;
      }
      if (Boolean(headSpec.cpuScaled) !== Boolean(baseSpec.cpuScaled)) {
        regressions.push(
          `changed ${group}.${metric}.cpuScaled (${Boolean(baseSpec.cpuScaled)} -> ${Boolean(headSpec.cpuScaled)})`,
        );
      }
      const higherIsBetter = lowerKeys.some((k) => typeof baseSpec[k] === 'number');
      for (const k of upperKeys) {
        if (typeof baseSpec[k] !== 'number') continue;
        if (typeof headSpec[k] !== 'number') {
          regressions.push(`removed upper bound ${group}.${metric}.${k} (was ${baseSpec[k]})`);
        } else if (headSpec[k] > baseSpec[k]) {
          regressions.push(`relaxed ${group}.${metric}.${k} (${baseSpec[k]} -> ${headSpec[k]})`);
        }
      }
      for (const k of lowerKeys) {
        if (typeof baseSpec[k] !== 'number') continue;
        if (typeof headSpec[k] !== 'number') {
          regressions.push(`removed lower bound ${group}.${metric}.${k} (was ${baseSpec[k]})`);
        } else if (headSpec[k] < baseSpec[k]) {
          regressions.push(`relaxed ${group}.${metric}.${k} (${baseSpec[k]} -> ${headSpec[k]})`);
        }
      }
      for (const k of baselineKeys) {
        if (typeof baseSpec[k] !== 'number') continue;
        if (typeof headSpec[k] !== 'number') {
          regressions.push(`removed ${group}.${metric}.${k} (was ${baseSpec[k]})`);
        } else if (higherIsBetter ? headSpec[k] < baseSpec[k] : headSpec[k] > baseSpec[k]) {
          regressions.push(`regressed ${group}.${metric}.${k} (${baseSpec[k]} -> ${headSpec[k]})`);
        }
      }
    }
  }
  return { ok: regressions.length === 0, regressions };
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
      if (ch === '\\' && i + 1 < s.length) {
        out += s[++i];
        continue;
      }
      if (ch === '\n' || ch === '\r' || ch === top) {
        ctx.pop();
        lastCode = ch;
      }
      continue;
    }
    if (top === '`') {
      out += ch;
      if (ch === '\\' && i + 1 < s.length) {
        out += s[++i];
        continue;
      }
      if (ch === '`') {
        ctx.pop();
        lastCode = '`';
        continue;
      }
      if (ch === '$' && s[i + 1] === '{') {
        out += '{';
        ctx.push('tpl');
        i += 1;
        lastCode = '{';
        continue;
      }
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
        if (s[r] === '\\' && r + 1 < s.length) {
          r += 1;
          continue;
        }
        if (s[r] === '[') inCls = true;
        else if (s[r] === ']') inCls = false;
        else if (s[r] === '/' && !inCls) {
          closed = true;
          break;
        }
      }
      if (closed) {
        out += s.slice(i, r + 1);
        i = r;
        lastCode = '/';
        continue;
      }
    }
    out += ch;
    if (ch === "'" || ch === '"' || ch === '`') {
      ctx.push(ch);
      continue;
    }
    if (ch === '{') {
      ctx.push('{');
      lastCode = '{';
      continue;
    }
    if (ch === '}' && (top === 'tpl' || top === '{')) {
      ctx.pop();
      lastCode = '}';
      continue;
    }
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
      if (ch === '\\' && i + 1 < idx) {
        i += 1;
        continue;
      }
      if ((q === "'" || q === '"') && (ch === '\n' || ch === '\r')) {
        q = '';
        continue;
      }
      if (ch === q) {
        q = '';
        lastCode = ch;
      }
    } else if (
      ch === '/' &&
      str[i + 1] !== '/' &&
      str[i + 1] !== '*' &&
      (lastCode === '' || '=(,[{;:?!&|+-*%^~'.includes(lastCode))
    ) {
      let r = i + 1;
      let inCls = false;
      let closed = false;
      for (; r < idx && str[r] !== '\n' && str[r] !== '\r'; r += 1) {
        if (str[r] === '\\' && r + 1 < idx) {
          r += 1;
          continue;
        }
        if (str[r] === '[') inCls = true;
        else if (str[r] === ']') inCls = false;
        else if (str[r] === '/' && !inCls) {
          closed = true;
          break;
        }
      }
      if (closed) {
        i = r;
        lastCode = '/';
      } else {
        lastCode = ch;
      }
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

function parseExpectSuppressionTokens(flat, { strict = false, checkStr = false } = {}) {
  const entries = [];
  const matchedSpans = [];
  const keyRe = strict
    ? /(?:["'`]|\[["'`])?\b(expectFail|expectStop)\b(?:["'`]|["'`]\])?\s*:/g
    : /(?:(["'])\b(expectFail|expectStop)\b\1|\b(expectFail|expectStop)\b)\s*:/g;
  let m;
  while ((m = keyRe.exec(flat)) !== null) {
    if (checkStr) {
      if (isInsideJsStringAt(flat, m.index)) continue;
      const before = flat.slice(0, m.index).trimEnd();
      if (before.length > 0 && !/[{,]$/.test(before)) continue;
    }
    matchedSpans.push([m.index, m.index + m[0].length]);
    const key = strict ? m[1] : (m[2] ?? m[3]);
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
  if (strict) {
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
  if (!Array.isArray(addedTokens) || !Array.isArray(baseTokens) || addedTokens.length === 0) return false;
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

function compareGatingFileSuppressions(baseText = '', headText = '') {
  const basePool = { expectFail: [], expectStop: [] };
  const baseFlat = stripJsCommentsSafe(baseText).replace(/\s+/g, ' ');
  for (const entry of parseExpectSuppressionTokens(baseFlat, { strict: false, checkStr: true })) {
    if (!entry.isNull && Array.isArray(entry.tokens) && entry.tokens.length > 0) {
      basePool[entry.key].push({ tokens: entry.tokens, used: false });
    }
  }
  basePool.expectFail.sort((a, b) => a.tokens.length - b.tokens.length);
  basePool.expectStop.sort((a, b) => a.tokens.length - b.tokens.length);
  const headFlat = collapseDynamicLiterals(decodeJsEscapes(stripJsCommentsSafe(headText))).replace(/\s+/g, ' ');
  for (const entry of parseExpectSuppressionTokens(headFlat, { strict: true, checkStr: true })) {
    if (entry.isNull) continue;
    if (!Array.isArray(entry.tokens)) return false;
    const match = basePool[entry.key].find((r) => !r.used && isMultisetSubset(entry.tokens, r.tokens));
    if (!match) return false;
    match.used = true;
  }
  return true;
}

const NATIVE_PICKER_RE =
  /^\+.*\b(showOpenFilePicker|showSaveFilePicker|input\.click\(\)|createElement\(['"]input['"]\))/;
const NATIVE_PICKER_TOKEN_RE =
  /\b(showOpenFilePicker|showSaveFilePicker|input\.click\(\)|createElement\(['"]input['"]\))/g;
const FAKE_FPS_RE = /^\+.*(?:achievedFps|presentFps|frameRate|fps)\s*[:=]\s*120\b/i;
const SELF_COMPARE_RE = /^\+.*sameRunBase\s*\(/;
const FORBIDDEN_LEGACY_COMPAT_RE =
  /^\+.*(?:\bSUPPORTED_EMSCRIPTEN\b|emscripten-6\.|engine-glue\.js|\bMemoryDirectoryHandle\b)/;
const POINTLESS_COMPAT_SHIM_RE =
  /^\+.*(?:backwards[- ]?compat|for older builds|legacy fallback|legacy single-(?:controller|face)|fallback for old|compat(?:ibility)? (?:shim|layer|alias|fallback)|deprecated alias)/i;
const HTML_HIDDEN_ATTR_RE = /^\+.*\bhidden(?:[\s=/>]|$)/;
const hasHtmlCommentOrHidden = (addedLine) =>
  addedLine.includes('<!--') ||
  addedLine.includes('-->') ||
  addedLine.includes('--!>') ||
  HTML_HIDDEN_ATTR_RE.test(addedLine);
const OFFLINE_MODE_RE =
  /^\+.*(?:オフラインモード|\bbuildOfflineCard\b|\bbuildExternalCard\b|\boffline[- ]?mode\b|you'?re offline|\boffline fallback\b|アプリ内に直接表示できません)/i;
const UNAUTHORIZED_UI_HTML_RE =
  /^\+.*(?:role=["'](?:dialog|alertdialog|banner)["']|id=["'](?:open-url-banner|storage-gate|[a-z0-9-]+-(?:banner|card|modal|dialog))["'])/i;
const APPROVED_HTML_DIALOG_RE = /id=["'](?:loading-modal|filedlg)["']/i;
const UNAUTHORIZED_UI_TS_RE =
  /^\+.*(?:#open-url-banner|#storage-gate|wv2-open-ext|EXTERNAL_CARD_CSS|\bshowOpenUrlBanner\b|setAttribute\s*\(\s*['"]role['"]\s*,\s*['"](?:dialog|alertdialog|banner)['"]|\brole\s*[:=]\s*['"](?:dialog|alertdialog|banner)['"]|(?:className|classList\.(?:add|toggle)|class\s*:)\s*(?:[+:]?=|\()?\s*['"][^'"]*\b(?!loading-modal\b)[a-z0-9-]+-(?:banner|modal)\b[^'"]*['"])/i;
const PIXEL_COPY_RE =
  /^\+.*(?:\b(?:createImageData|getImageData|putImageData|toDataURL|toBlob|convertToBlob|createImageBitmap|drawImage)\s*\(|\bnew\s+ImageData\s*\(|\b(?:willReadFrequently|(?:fle|ss)_b2d_flush)\b|getContext\s*\(\s*['"]2d['"]|b2d-skia)/;

// L-104: Constructed dynamically from short fragments so guard/scan.sh never flags this module.
export const LEGACY_FL_NAME_RE = new RegExp(
  [
    ['fl', 'studio', 'web'].join('-'),
    `${['fl', 'web'].join('-')}-(?:assets|cache|artifacts)`,
    `${['fl', 'cabbagelettuce', 'com'].join('\\.')}`,
    `${['FL', 'Studio'].join(' ')} [Ww]eb`,
    `${['FL', 'Studio'].join(' ')} asks:`,
    `\\.${['fl', 'pack'].join('')}(?:[^A-Za-z0-9_]|$)`,
    `(?:^|[^A-Za-z0-9_])(?:${[
      ['fl', 'Oz'].join('-'),
      ['fl', 'engine', 'Oz'].join('-'),
      ['fl', 'engine'].join('-'),
      ['fl', 'render'].join('-'),
      `${['fl', 'asset'].join('-')}(?:-write)?`,
      ['fl', 'probe', ''].join('-'),
      ['data', 'fl', 'webview2'].join('-'),
      ['__', 'fl', 'Worker'].join(''),
      ['emscripten', 'fruity', 'v1'].join('-'),
      ['fl', 'pack1'].join(''),
      ['fl', 'seedp1'].join(''),
      ['FL', 'SEEDP1'].join(''),
      ['FL', 'PK'].join(''),
      ['fle', 'out'].join('-'),
      ['fle', 'open', 'url'].join('-'),
      ['fle', 'AudioSab'].join(''),
      ['FL', 'ASSETS', 'DIR'].join('_'),
      ['FL', 'PERF', 'LOG'].join('_'),
      ['fl', 'engine6'].join('') + '\\.wasm',
      ['extract', 'fl'].join('-') + '\\.mjs',
      ['fl', 'installer'].join('-'),
      ['Fruity', 'Engine'].join(''),
      ['Fruity', 'Options'].join(''),
      ['Fruity', 'Hints'].join(''),
      `--${['fruity', 'hints'].join('-')}`,
      ['last', 'Fle'].join(''),
      ['PERF', 'EXIT', 'LAST', 'FLE', 'MAX'].join('_'),
      `${['fle', ''].join('_')}[A-Za-z0-9_]+`,
      `${['FLE', ''].join('_')}[A-Z0-9_]+`,
      `${['fe', ''].join('-')}(?:build|decode|interp|pe|rt-rust|wasmgen)`,
      `${['fe', ''].join('_')}(?:build|decode|interp|pe|rt_rust|wasmgen)`,
      `--${['fle', 'args'].join('-')}`,
      ['rust', 'fe', 'build'].join('-'),
    ].join('|')})(?:[^A-Za-z0-9_]|$)`,
    `\\/${['fl', ''].join('')}\\/(?:state|cache|license)(?:[^A-Za-z0-9_]|$)`,
    `${['fle', ':'].join('')} ${['restart', 'requested'].join('-')}`,
    `(?:["'\`^]|\\[err\\] )${['fru', 'ity'].join('')}: `,
  ].join('|'),
);
const LEGACY_FL_PATH_RE = new RegExp(
  `(?:^|/)(?:${[['fle', ''].join('_'), ['fe', ''].join('-'), ['fru', 'ity'].join(''), ['extract', 'fl'].join('-'), ['fl', 'installer'].join('-')].join('|')})`,
);
const LEGACY_FL_SKIP_FILES = new Set([
  'guard/scan.sh',
  'spec/guard.test.sh',
  'spec/harness-v2.test.mjs',
  'tools/harness-v2/diff-review.mjs',
  'tools/harness/diff-review.mjs',
]);

// L-141: Added-lines-only ban on per-function, per-DLL, and per-plugin patches (ADR-018).
const L141_BANNED_ADD_PATH_RES = [
  /^lift\/harness\/hooks\//i,
  /^lift\/runtime\/ss_hle\.[ch]$/i,
  /^lift\/harness\/b2d1\//i,
  /^lift\/data\/prune-[^/]+\.tsv$/i,
  /^lift\/harness\/seeds\/[^/]*-seeds[^/]*\.txt$/i,
  /^lift\/harness\/seeds\/hyb-U-[^/]+\.txt$/i,
  /^lift\/harness\/seeds\/mt4-hyb-U-filter\.tsv$/i,
  /^lift\/harness\/seeds\/mt4-atomic-functions[^/]*\.tsv$/i,
  /^lift\/harness\/seeds\/ship-hot-units[^/]*\.tsv$/i,
  /^lift\/plugins\/[^/]+\/seeds\.tsv$/i,
  /^lift\/plugins\/[^/]+\/rva-tables\.txt$/i,
  /^lift\/plugins\/[^/]+\/data\.tsv$/i,
  /^inputs\/plugin-hooks\.tsv$/i,
  /^inputs\/builtin-excluded\.tsv$/i,
  /^inputs\/plugin-options\.tsv$/i,
];
const L141_PLUGIN_TSV_RE = /^lift\/plugins\/[^/]+\/plugin\.tsv$/i;
const L141_ARGS_FILE_RE = /^lift\/harness\/.+\.args$/i;
const L141_HYB_ARGS_TSV_RE = /^lift\/harness\/(?:.+\/)?hyb-args\.tsv$/i;
const L141_MODULES_TSV_RE = /^lift\/harness\/(?:.+\/)?modules\.tsv$/i;
const L141_PATCH_FLAG_RE =
  /(?:^|\s)(--(?:seh-handler|hook-points|site-overrides|swap-entries|hle-entries|prune-list|rva-tables|seeds|roots|select-file|rel-sites|hybrid-only))(?:(?:=| +)(?!--)([^\s]+))?/gi;
const L141_CODE_PATCH_FLAG_VAL_RE =
  /(?:^|\s)(--(?:seh-handler|hook-points|site-overrides|swap-entries|hle-entries|prune-list|rva-tables|seeds|roots|select-file|rel-sites|hybrid-only))(?:=| +)(?!--)(0x[0-9a-f]+|[^\s"'`#]*(?:[/\\][^\s"'`#]+|\.(?:txt|tsv|patch)))/gi;
const L141_SS_BUILD_PATCH_FLAG_RE =
  /(?<![A-Za-z0-9_-])(--(?:seh-handler|hook-points|site-overrides|swap-entries|hle-entries|prune-list|rva-tables|seeds|roots|select-file|rel-sites|hybrid-only))(?=$|[\s={])/gi;
const L141_CODE_RVA_OR_OMIT_FMT_RE = /\b(rva:|omit=)(?:0x|\{)/gi;
const L141_CODE_PATCH_FLAG_PAIR_RE =
  /["'](--(?:seh-handler|hook-points|site-overrides|swap-entries|hle-entries|prune-list|rva-tables|seeds|roots|select-file|rel-sites|hybrid-only))["']\s*,\s*["'](?!--)(0x[0-9a-f]+|[^"'\s#]*(?:[/\\][^"'\s#]+|\.(?:txt|tsv|patch)))["']/gi;
const L141_CODE_PATCH_PATH_RE =
  /(?:lift\/(?:harness\/(?:hooks\/[^\s"'`]+|b2d1\/[^\s"'`]+|seeds\/(?:[^/\s"'`]*-seeds[^/\s"'`]*\.txt|hyb-U-[^/\s"'`]+\.txt|mt4-hyb-U-filter\.tsv|mt4-atomic-functions[^/\s"'`]*\.tsv|ship-hot-units[^/\s"'`]*\.tsv))|data\/prune-[^/\s"'`]+\.tsv|plugins\/[^/\s"'`]+\/(?:seeds\.tsv|rva-tables\.txt|data\.tsv))|inputs\/(?:plugin-hooks|builtin-excluded|plugin-options)\.tsv)/gi;
const L141_RVA_LIST_RE = /\brva:(0x[0-9a-f]+(?:,\s*0x[0-9a-f]+)*)/gi;
const L141_OMIT_EQ_RE = /\bomit=(0x[0-9a-f]+(?:,\s*0x[0-9a-f]+)*)/gi;
const L141_HEX_RE = /\b0x[0-9a-f]+\b/gi;
const L141_DELPHI_CLASS_RE =
  /\b(TMIDIForm|TFruityLoopsMainForm|TPlugListForm|TQuickPopupMenuWindow|TMixerThread_ASIO|TSTBThread)\b/gi;
const L141_TARGET_CODE_RE =
  /(vital\.vst3|ilvideo|iltools|quickfontcache|blend2d|flengine|elastique|dsp_ippv2|python312)|(?<![A-Za-z0-9])(serum|maximus|khs|vocodex|lameenc|ilsvg|sytrus|luxeverb)/gi;
const L141_FRUITY_LITERAL_RE = /(?<![A-Za-z0-9])(fruity)/gi;
const L141_DLL_OR_VST3_LITERAL_RE = /(?<![A-Za-z0-9_])([A-Za-z0-9][A-Za-z0-9._+-]*\.(?:dll|vst3))(?![A-Za-z0-9_])/gi;
// Strict exact-versioned Windows system DLL families (zero open alphabetic wildcards).
const L141_WINDOWS_SYSTEM_DLL_FAMILIES_RE =
  /^(?:d3d(?:8|9|10|10_1|11|12)|d3d(?:10|12)core|d3d8thk|d3dcompiler_(?:3[3-9]|4[0-7])|d3dx(?:9_(?:2[4-9]|3\d|4[0-3])|10_(?:3[3-9]|4[0-3])|11_(?:42|43))|xaudio2_[0-9]|xinput(?:1_[1-4]|9_1_0|uap)|x3daudio1_[0-7]|xapofx1_[1-5]|xactengine[23]_[0-9]|msxml[2346]?|(?:atl|concrt|mfc|msvcm|msvcp|msvcr|vcomp)(?:60|70|71|80|90|100|110|120|140)|(?:msvcp|msvcr)120_app|msvcp140_(?:1|2|atomic_wait|codecvt_ids)|vcruntime140(?:_1|_threads)?)\.dll$/;
const L141_APISET_DLL_RE = /^((?:api|ext)-ms-win-[a-z0-9-]+)-l\d+-\d+(?:-\d+)?\.dll$/;
const L141_WINDOWS_APISET_STEMS = new Set([
  ...[
    'appmodel-runtime appmodel-runtime-internal base-bootconfig base-util core-apiquery core-appcompat',
    'core-appinit core-atoms core-backgroundtask core-calendar core-com core-com-midlproxystub',
    'core-com-private core-comm core-console core-console-ansi core-console-internal core-crt',
    'core-datetime core-debug core-delayload core-enclave core-errorhandling core-featurestaging',
    'core-fibers core-file core-file-ansi core-firmware core-guard core-handle core-heap',
    'core-heap-obsolete core-interlocked core-io core-ioring core-job core-kernel32-legacy',
    'core-kernel32-legacy-ansi core-kernel32-private core-largeinteger core-libraryloader',
    'core-libraryloader-private core-localization core-localization-ansi core-localization-obsolete',
    'core-localization-private core-localregistry core-marshal core-memory core-misc',
    'core-multipleproviderrouter core-namedpipe core-namedpipe-ansi core-namespace core-namespace-ansi',
    'core-normalization core-path core-pcw core-perfcounters core-perfstm core-privateprofile',
    'core-processenvironment core-processenvironment-ansi core-processsecurity core-processsnapshot',
    'core-processthreads core-processtopology core-processtopology-obsolete core-processtopology-private',
    'core-profile core-psapi core-psapi-ansi core-psapi-obsolete core-psapiansi core-psm-appnotify',
    'core-psm-key core-quirks core-realtime core-registry core-registry-private core-registryuserspecific',
    'core-rtlsupport core-shlwapi-legacy core-shlwapi-obsolete core-shutdown core-shutdown-ansi',
    'core-sidebyside core-sidebyside-ansi core-slapi core-state-helpers core-string core-string-obsolete',
    'core-stringansi core-stringloader core-synch core-synch-ansi core-sysinfo core-systemtopology',
    'core-threadpool core-threadpool-legacy core-threadpool-private core-timezone core-timezone-private',
    'core-toolhelp core-ums core-url core-util core-version core-version-private core-versionansi',
    'core-windowsceip core-windowserrorreporting core-winrt core-winrt-error core-winrt-errorprivate',
    'core-winrt-propertysetprivate core-winrt-registration core-winrt-robuffer',
    'core-winrt-roparameterizediid core-winrt-string core-wow64 core-xstate crt-conio crt-convert',
    'crt-environment crt-filesystem crt-heap crt-locale crt-math crt-multibyte crt-private crt-process',
    'crt-runtime crt-stdio crt-string crt-time crt-utility deprecated-apis-advapi deprecated-apis-legacy',
    'deprecated-apis-obsolete devices-config devices-query devices-swdevice downlevel-advapi32',
    'downlevel-kernel32 downlevel-normaliz downlevel-ole32 downlevel-shell32 downlevel-shlwapi',
    'downlevel-user32 downlevel-version dwmapi dx-d3dkmt eventing-classicprovider eventing-consumer',
    'eventing-controller eventing-legacy eventing-obsolete eventing-provider eventing-tdh eventlog-legacy',
    'eventlog-private gaming-deviceinformation gaming-tcui gdi-dpiinfo http-time legacy-shlwapi',
    'mm-joystick mm-mci mm-misc mm-mme mm-playsound mm-time ntuser-dc-access ntuser-ie-message',
    'ntuser-ie-window ntuser-ie-wmpointer ntuser-rectangle ntuser-sysparams obsolete-localization',
    'obsolete-psapi obsolete-shlwapi ole32-ie oobe-notification perf-legacy power-base',
    'power-limitsmanagement power-setting ro-typeresolution rtcore-ntuser-clipboard rtcore-ntuser-draw',
    'rtcore-ntuser-powermanagement rtcore-ntuser-private rtcore-ntuser-shell rtcore-ntuser-synch',
    'rtcore-ntuser-window rtcore-ntuser-winevent rtcore-ntuser-wmpointer rtcore-ole32-clipboard',
    'security-accesshlpr security-activedirectoryclient security-appcontainer security-audit',
    'security-base security-base-ansi security-base-private security-capability security-cpwl',
    'security-credentials security-cryptoapi security-grouppolicy security-isolatedcontainer',
    'security-isolationapi security-isolationpolicy security-logon security-lsalookup',
    'security-lsalookup-ansi security-lsapolicy security-provider security-provider-ansi security-sddl',
    'security-sddl-ansi security-sddl-private security-sddlparsecond security-systemfunctions',
    'security-trustee service-core service-core-ansi service-legacy service-management service-private',
    'service-winsvc shcore-comhelpers shcore-obsolete shcore-path shcore-registry shcore-scaling',
    'shcore-stream shcore-stream-winrt shcore-sysinfo shcore-taskpool shcore-thread shcore-unicodeansi',
    'shell-shdirectory shell-shellcom shell-shellfolders shlwapi-ie shlwapi-winrt-storage',
    'stateseparation-helpers',
  ]
    .join(' ')
    .split(/\s+/)
    .map((s) => `api-ms-win-${s}`),
  ...[
    'adsi-activeds advapi32-auth advapi32-encryptedfile advapi32-eventingcontroller advapi32-eventlog',
    'advapi32-eventlog-ansi advapi32-hwprof advapi32-idletask advapi32-lsa advapi32-msi',
    'advapi32-npusername advapi32-ntmarta advapi32-registry advapi32-safer advapi32-shutdown',
    'appcompat-apphelp appmodel-opc authz-claimpolicies authz-context base-psapi base-rstrtmgr',
    'bluetooth-apis bluetooth-apis-internal bluetooth-apis-private cluster-clusapi cluster-resutils',
    'com-ole32 com-sta compositor-hosting core-iuri core-marshal drvinst-desktop dwmapi-ext',
    'dwmapidxgi-ext dx-d3d9 dx-d3dkmt-dxcore dx-d3dkmt-gdi dx-ddraw dx-dinput8 dxcore dxcore-internal',
    'eventing-pdh eventing-tdh-ext eventing-tdh-priv gaming-xinput gdi-clipping gdi-dc gdi-dc-create',
    'gdi-devcaps gdi-draw gdi-font gdi-gdiplus gdi-metafile gdi-path gdi-print gdi-private gdi-render',
    'gdi-rgn gdi-wcs kernel32-appcompat kernel32-datetime kernel32-elevation kernel32-errorhandling',
    'kernel32-file kernel32-localization kernel32-package kernel32-package-current kernel32-process',
    'kernel32-quirks kernel32-registry kernel32-sidebyside kernel32-transacted kernel32-updateresource',
    'kernel32-windowserrorreporting kernelbase-processthread mapi-mapi32 media-avi mm-msacm mm-pehelper',
    'mm-wmvcore msi-misc msimg-draw networking-wlanapi ntdsapi-activedirectoryclient ntuser-caret',
    'ntuser-chartranslation ntuser-dc-access-ext ntuser-dialogbox ntuser-draw ntuser-gui ntuser-keyboard',
    'ntuser-keyboard-ansi ntuser-menu ntuser-message ntuser-misc ntuser-mit ntuser-mouse',
    'ntuser-powermanagement ntuser-private ntuser-rawinput ntuser-rectangle-ext ntuser-rim',
    'ntuser-rotationmanager ntuser-server ntuser-string ntuser-synch ntuser-sysparams-ext',
    'ntuser-touch-hittest ntuser-uicontext-ext ntuser-window ntuser-windowclass ntuser-windowstation',
    'ntuser-windowstation-ansi odbc-odbc32 ole32-bindctx ole32-ie-ext ole32-oleautomation oleacc',
    'printer-prntvpt printer-winspool printer-winspool-core profile-extender ras-rasapi32 ras-rasdlg',
    'ras-tapi32 ro-typeresolution rtcore-gdi-devcaps rtcore-gdi-object rtcore-gdi-rgn',
    'rtcore-ntuser-cursor rtcore-ntuser-dc-access rtcore-ntuser-dpi rtcore-ntuser-iam',
    'rtcore-ntuser-inputintercept rtcore-ntuser-integration rtcore-ntuser-keyboard rtcore-ntuser-message',
    'rtcore-ntuser-message-ansi rtcore-ntuser-rawinput rtcore-ntuser-synch-ext rtcore-ntuser-syscolors',
    'rtcore-ntuser-sysparams rtcore-ntuser-usersecurity rtcore-ntuser-window rtcore-ntuser-window-ansi',
    'rtcore-ntuser-window-ext rtcore-ntuser-winevent-ext rtcore-ntuser-wmpointer rtcore-ole32-dragdrop',
    'rtcore-ole32-misc secur32-translatename security-credui security-cryptui security-kerberos',
    'security-slc session-usertoken session-winsta session-wtsapi32 setupapi-classinstallers setupapi-inf',
    'setupapi-logging shell-aclui shell-comctl32 shell-comctl32-da shell-comctl32-init',
    'shell-comctl32-window shell-comdlg32 shell-exports-internal shell-propsys shell-shdocvw',
    'shell-shell32 shell-shlwapi sxs-oleautomation tsf-msctf uiacore usp10 uxtheme-themes',
    'wevtapi-eventlog wlan-scard',
  ]
    .join(' ')
    .split(/\s+/)
    .map((s) => `ext-ms-win-${s}`),
]);
const L141_WINDOWS_SYSTEM_DLLS = new Set(
  [
    'acledit aclui activeds actxprxy adsldp adsldpc advapi32 advpack amsi amstream apisetschema apphelp',
    'appxdeploymentclient atl atlthunk atmlib authz avicap32 avifil32 avrt bcp47langs bcrypt bcryptprimitives',
    'bluetoothapis browcli browseui cabinet cabview capi2032 cards cdosys cfgmgr32 clusapi colorcnv combase',
    'comcat comctl32 comdlg32 coml2 compstui comsvcs connect coremessaging credui crtdll crypt32 cryptdlg',
    'cryptdll cryptext cryptnet cryptowinrt cryptsp cryptui ctapi32 ctl3d32 d2d1 d3dim d3dim700 d3drm d3dxof',
    'dataexchange davclnt dbgeng dbghelp dciman32 dcomp ddraw ddrawex devenum dhcpcsvc dhcpcsvc6 diasymreader',
    'difxapi dinput dinput8 directmanipulation directml dispex dmband dmcompos dmime dmloader dmscript dmstyle',
    'dmsynth dmusic dmusic32 dnsapi dplay dplayx dpnaddr dpnet dpnhpast dpnhupnp dpnlobby dpvoice dpwsockx',
    'drmclien dsdmo dsound dsquery dssenh dsuiext dswave dwmapi dwrite dx8vb dxcore dxdiagn dxgi dxtrans dxva2',
    'esent evr explorerframe faultrep fci fdi feclient fltlib fntcache fontsub fusion fwpuclnt gameux gamingtcui',
    'gdi32 gdi32full gdiplus geolocation glu32 gpkcsp graphicscapture hal hid hlink hnetcfg hrtfapo httpapi',
    'hvsimanagementapi ia2comproxy iccvid icm32 icmp icmui idndl ieframe ieproxy iertutil imagehlp imm32',
    'inetcomm inetmib1 infosoft initpki inkobj inseng iphlpapi iprop ir50_32 itircl itss jscript jsproxy',
    'kerberos kernel.appcore kernel32 kernelbase ksuser ktmw32 loadperf localspl localui logoncli lz32',
    'magnification mapi32 mapistub mciavi32 mcicda mciqtz32 mciseq mciwave mf mf3216 mfasfsrcsnk mferror',
    'mfh264enc mfmediaengine mfmp4srcsnk mfplat mfplay mfreadwrite mfsrcsnk mgmtapi midimap mlang mmcndmgr',
    'mmdevapi mp3dmod mpr mprapi msacm32 msado15 msasn1 msauddecmft mscat32 mscms mscoree mscorwks msctf',
    'msctfmonitor msctfp msdaps msdasql msdelta msdmo msdrm msftedit mshtml msi msident msimg32 msimsg msimtf',
    'msisip msls31 msmpeg2vdec msnet32 mspatcha msports msrle32 mssign32 mssip32 mstask msttsengine msv1_0',
    'msvcirt msvcp_win msvcrt msvcrt20 msvcrt40 msvcrtd msvfw32 msvidc32 msvproc mswsock mtxdm ncrypt nddeapi',
    'netapi32 netcfgx netprofm netutils newdev ninput normaliz npmshtml npptools nsi ntdll ntdsapi ntprint',
    'objsel odbc32 odbcbcp odbccp32 odbccu32 ole32 oleacc oleaut32 olecli32 oledb32 oledlg olepro32 olesvr32',
    'olethk32 opcservices opencl opengl32 packager pdh photometadatahandler pidgen powrprof printui prntvpt',
    'profapi propsys psapi pstorec pwrshplugin qasf qcap qdvd qedit qmgr qmgrprxy quartz query qwave rasapi32',
    'rasdlg regapi resampledmo resutils riched20 riched32 rometadata rpcrt4 rsabase rsaenh rstrtmgr rtutils',
    'rtworkq samlib sapi sas scarddlg scardsvr sccbase schannel schedsvc scrobj scrrun sechost secur32 security',
    'sensapi serialui setupapi sfc sfc_os shcore shdoclc shdocvw shell32 shfolder shlwapi slbcsp slc snmpapi',
    'softpub spoolss sppc srclient srvcli srvsvc sspicli sti strmdll svrapi sxs t2embed tapi32 taskschd tbs tdh',
    'threadpoolwinrt traffic twain_32 twinapi.appcore tzres ucrtbase ucrtbased uianimation uiautomationcore',
    'uiribbon unicows updspapi url urlmon user32 userenv usp10 utildll uxtheme vbscript vcomp vdmdbg version',
    'vga virtdisk vssapi vulkan-1 w32skrnl wbemdisp wbemprox wdscore webservices websocket webview2loader wer',
    'wevtapi wevtsvc wiaservc wimgapi win32u winbio winbrand windowscodecs windowscodecsext winfax wing32',
    'winhttp wininet winmm winmmbase winnls32 winprint winrnr winscard winsta wintab32 wintrust wintypes winusb',
    'windows.applicationmodel windows.devices.bluetooth windows.devices.enumeration windows.devices.usb',
    'windows.gaming.input windows.gaming.ui.gamebar windows.globalization windows.graphics.capture',
    'windows.media windows.media.devices windows.media.mediacontrol windows.media.speech windows.networking',
    'windows.networking.connectivity windows.networking.hostname windows.perception.stub',
    'windows.security.authentication.onlineid windows.security.credentials.ui.userconsentverifier',
    'windows.storage.applicationdata windows.system.profile.systemmanufacturers windows.ui windows.web',
    'wkscli wlanapi wlanui wldap32 wldp wmadmod wmasf wmi wmiutils wmp wmphoto wmvcore wmvdecod wnaspi32',
    'wofutil wow32 wow64 wow64cpu wow64win wpc wpcap ws2_32 wsdapi wshbth wship6 wsnmp32 wsock32 wtsapi32 wuapi',
    'wuaueng xmllite xolehlp xpsprint xpssvcs xtajit64',
  ]
    .join(' ')
    .split(/\s+/)
    .map((stem) => `${stem}.dll`),
);
const L141_SS_BUILD_GENERIC_FRUITY_RE =
  /(?:Plugins(?:\\+|\/)Fruity(?:(?:\\+|\/)(?:Effects|Generators)(?:\\+|\/)?)?|Installed(?:\\+|\/)(?:Effects|Generators)(?:\\+|\/)Fruity(?:\.nfo)?|Installed plugins\/(?:Effects|Generators)\/Fruity|^Fruity$)/g;
const L141_CODE_OP_RE =
  /(?:["'`]|[\w$]\s*\(|;|[!=]==?|\b(?:strcmp|stricmp|_stricmp|strcasecmp|strncmp|strncasecmp|strstr|strcasestr|wcscmp|wcsicmp|_wcsicmp|wcsstr|memcmp|atom_named)\s*\(|\.(?:includes|startsWith|endsWith|indexOf|match|matchAll|test|contains|eq_ignore_ascii_case)\s*\()/;

function extractRustTestIncludes(src = '') {
  const tokens = [];
  for (const m of src.matchAll(/#\s*\[\s*path\s*=\s*(?:r#*)?"([^"]*)"/g)) {
    const ref = m[1].replace(/\\/g, '/').toLowerCase();
    if (/(?:^|\/)tests\//.test(ref)) tokens.push(`rust-test-include:${ref}`);
  }
  const pairs = { '(': ')', '[': ']', '{': '}' };
  for (const m of src.matchAll(/\binclude(?:_str|_bytes)?!\s*([([{])/g)) {
    const open = m[1];
    const close = pairs[open];
    let depth = 1;
    let inStr = false;
    let i = m.index + m[0].length;
    while (i < src.length && depth > 0) {
      const ch = src[i];
      if (inStr) {
        if (ch === '\\' && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === open) {
        depth += 1;
      } else if (ch === close) {
        depth -= 1;
      }
      i += 1;
    }
    const end = depth === 0 ? i - 1 : i;
    const inner = src
      .slice(m.index + m[0].length, end)
      .replace(/\\/g, '/')
      .toLowerCase();
    if (/(?:^|["'/])tests\//.test(inner)) {
      tokens.push(`rust-test-include:${inner.replace(/\s+/g, '')}`);
    }
  }
  return tokens;
}

function stripFormatPlaceholdersForDllScan(lit = '') {
  return String(lit ?? '')
    .replace(/%%/g, ' ')
    .replace(/\{\{|\}\}/g, ' ')
    .replace(/\$\{[^{}]*\}/g, '')
    .replace(/\{[^{}]*\}/g, '')
    .replace(/%(?:[-+ #0']*(?:\*|\d+)?(?:\.(?:\*|\d+))?(?:hh|h|ll|l|j|z|t|L|I64|I32|I)?[diuoxXfFeEgGaAcspnS])/g, '');
}

function maskBlockComments(src = '', { isRust = false, isC = false } = {}) {
  const s = String(src ?? '');
  if (!s.includes('/*')) return s;
  let out = '';
  let lastCode = '';
  const ctx = ['code'];
  let rawHashes = 0;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1] ?? '';
    const top = ctx[ctx.length - 1];
    if (top === '"' || top === "'") {
      out += ch;
      if (ch === '\\' && i + 1 < s.length) {
        out += s[++i];
        i += 1;
        continue;
      }
      if (ch === top || (!isRust && (ch === '\n' || ch === '\r'))) {
        ctx.pop();
        lastCode = ch;
      }
      i += 1;
      continue;
    }
    if (top === 'raw_rs') {
      out += ch;
      if (ch === '"' && s.slice(i + 1, i + 1 + rawHashes) === '#'.repeat(rawHashes)) {
        out += '#'.repeat(rawHashes);
        i += rawHashes + 1;
        ctx.pop();
        lastCode = '"';
        continue;
      }
      i += 1;
      continue;
    }
    if (top === '`') {
      out += ch;
      if (ch === '\\' && i + 1 < s.length) {
        out += s[++i];
        i += 1;
        continue;
      }
      if (ch === '`') {
        ctx.pop();
        lastCode = '`';
        i += 1;
        continue;
      }
      if (ch === '$' && next === '{') {
        out += '{';
        ctx.push('tpl');
        i += 2;
        lastCode = '{';
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      const nl = s.indexOf('\n', i + 2);
      const end = nl < 0 ? s.length : nl + 1;
      out += s.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      const start = i;
      i += 2;
      while (i < s.length && depth > 0) {
        if (isRust && s[i] === '/' && s[i + 1] === '*') {
          depth += 1;
          i += 2;
          continue;
        }
        if (s[i] === '*' && s[i + 1] === '/') {
          depth -= 1;
          i += 2;
          continue;
        }
        i += 1;
      }
      out += s.slice(start, i).replace(/[^\r\n]/g, ' ');
      continue;
    }
    if (isRust && (ch === 'r' || (ch === 'b' && next === 'r')) && (i === 0 || !/[A-Za-z0-9_]/.test(s[i - 1]))) {
      const rm = /^b?r(#*)"/.exec(s.slice(i));
      if (rm) {
        rawHashes = rm[1].length;
        out += rm[0];
        ctx.push('raw_rs');
        i += rm[0].length;
        continue;
      }
    }
    if (isRust && ch === "'") {
      const cm = RUST_CHAR_LIT_RE.exec(s.slice(i));
      if (cm) {
        out += cm[0];
        i += cm[0].length;
        lastCode = "'";
        continue;
      }
      out += ch;
      lastCode = ch;
      i += 1;
      continue;
    }
    if (!isRust && !isC && ch === '/' && (lastCode === '' || '=(,[{;:?!&|+-*%^~'.includes(lastCode))) {
      let r = i + 1;
      let inCls = false;
      let closed = false;
      for (; r < s.length && s[r] !== '\n' && s[r] !== '\r'; r += 1) {
        if (s[r] === '\\' && r + 1 < s.length) {
          r += 1;
          continue;
        }
        if (s[r] === '[') inCls = true;
        else if (s[r] === ']') inCls = false;
        else if (s[r] === '/' && !inCls) {
          closed = true;
          break;
        }
      }
      if (closed) {
        out += s.slice(i, r + 1);
        i = r + 1;
        lastCode = '/';
        continue;
      }
    }
    if (ch === '"' || (!isRust && ch === "'")) {
      out += ch;
      ctx.push(ch);
      i += 1;
      continue;
    }
    if (!isRust && !isC && ch === '`') {
      out += ch;
      ctx.push('`');
      i += 1;
      continue;
    }
    if (!isRust && !isC && ch === '{') {
      out += ch;
      ctx.push('{');
      lastCode = '{';
      i += 1;
      continue;
    }
    if (!isRust && !isC && ch === '}' && (top === 'tpl' || top === '{')) {
      out += ch;
      ctx.pop();
      lastCode = '}';
      i += 1;
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) lastCode = ch;
    i += 1;
  }
  return out;
}

function maskL141ExcludedSpans(src = '', { isRust = false, isC = false } = {}) {
  const s = String(src ?? '');
  const rawLines = s.split(/\r?\n/);
  const noBlockComments = maskBlockComments(s, { isRust, isC });
  const finalText = isRust ? maskRustCfgTestSpans(noBlockComments).maskedLines.join('\n') : noBlockComments;
  const maskedLines = finalText.split(/\r?\n/);
  const maskedLineSet = new Set();
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    if (maskedLines[idx] !== rawLines[idx]) maskedLineSet.add(idx + 1);
  }
  return { maskedLines, maskedLineSet };
}

function isAllowedWindowsSystemDll(dllName = '') {
  const lower = String(dllName ?? '').toLowerCase();
  if (L141_WINDOWS_SYSTEM_DLLS.has(lower) || L141_WINDOWS_SYSTEM_DLL_FAMILIES_RE.test(lower)) return true;
  const apiset = L141_APISET_DLL_RE.exec(lower);
  return apiset !== null && L141_WINDOWS_APISET_STEMS.has(apiset[1]);
}

function decodeCLiteralEscapes(src = '') {
  return String(src ?? '').replace(
    /\\(\\|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([0-7]{1,3}))/g,
    (m, _, hex, u4, u8, oct) => {
      if (hex) return String.fromCharCode(Number.parseInt(hex, 16));
      if (u4) return String.fromCharCode(Number.parseInt(u4, 16));
      if (u8) {
        const cp = Number.parseInt(u8, 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
      }
      if (oct) return String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
      return m;
    },
  );
}

function decodeRustLiteralEscapes(src = '') {
  return String(src ?? '').replace(
    /\\(\\|\r?\n[ \t]*|x([0-9a-fA-F]{2})|u\{([0-9a-fA-F_]{1,6})\})/g,
    (m, whole, hex, uBrace) => {
      if (whole === '\\') return m;
      if (hex) return String.fromCharCode(Number.parseInt(hex, 16));
      if (uBrace) {
        const cp = Number.parseInt(uBrace.replace(/_/g, ''), 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
      }
      return '';
    },
  );
}

function collapseCAdjacentStrings(src = '') {
  let out = String(src ?? '').replace(/\\\r?\n/g, '');
  for (let pass = 0; pass < 6; pass += 1) {
    const next = out.replace(/"((?:[^"\\]|\\.)*)"\s*(?:L|u8|u|U)?"((?:[^"\\]|\\.)*)"/g, '"$1$2"');
    if (next === out) break;
    out = next;
  }
  return out;
}

function collapseRustStaticStrings(src = '') {
  let out = String(src ?? '').replace(/\\\r?\n[ \t]*/g, '');
  for (let pass = 0; pass < 6; pass += 1) {
    const next = out
      .replace(/\b(?:String|Box)::from\s*\(\s*"((?:[^"\\]|\\.)*)"\s*\)/g, '"$1"')
      .replace(/\bCow::(?:Borrowed|Owned)\s*\(\s*"((?:[^"\\]|\\.)*)"\s*\)/g, '"$1"')
      .replace(/"((?:[^"\\]|\\.)*)"\s*\.\s*(?:to_owned|to_string|as_str|into)\s*\(\s*\)/g, '"$1"')
      .replace(/"((?:[^"\\]|\\.)*)"\s*\+\s*&?\s*"((?:[^"\\]|\\.)*)"/g, '"$1$2"')
      .replace(
        /\bconcat!\s*\(\s*((?:"(?:[^"\\]|\\.)*"\s*(?:,\s*"(?:[^"\\]|\\.)*"\s*)*,?\s*))\)/g,
        (_, list) => `"${[...list.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]).join('')}"`,
      )
      .replace(
        /\[\s*((?:"(?:[^"\\]|\\.)*"\s*(?:,\s*"(?:[^"\\]|\\.)*"\s*)*,?\s*))\]\s*\.\s*concat\s*\(\s*\)/g,
        (_, list) => `"${[...list.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]).join('')}"`,
      )
      .replace(
        /\[\s*((?:"(?:[^"\\]|\\.)*"\s*(?:,\s*"(?:[^"\\]|\\.)*"\s*)*,?\s*))\]\s*\.\s*join\s*\(\s*"((?:[^"\\]|\\.)*)"\s*\)/g,
        (_, list, sep) => `"${[...list.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]).join(sep)}"`,
      )
      .replace(
        /\bformat!\s*\(\s*"((?:[^"\\]|\\.)*)"\s*,\s*((?:(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*)?"(?:[^"\\]|\\.)*"\s*(?:,\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*)?"(?:[^"\\]|\\.)*"\s*)*,?\s*))\)/g,
        (full, fmt, list) => {
          const posArgs = [];
          const namedArgs = new Map();
          for (const am of list.matchAll(/(?:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*)?"((?:[^"\\]|\\.)*)"/g)) {
            if (am[1]) namedArgs.set(am[1], am[2]);
            else posArgs.push(am[2]);
          }
          let nextIdx = 0;
          let changed = false;
          const replaced = fmt.replace(/\{([A-Za-z0-9_]*)\}/g, (ph, key) => {
            if (key === '') {
              if (nextIdx < posArgs.length) {
                changed = true;
                return posArgs[nextIdx++];
              }
              return ph;
            }
            if (/^\d+$/.test(key)) {
              const idx = Number(key);
              if (idx < posArgs.length) {
                changed = true;
                return posArgs[idx];
              }
              return ph;
            }
            if (namedArgs.has(key)) {
              changed = true;
              return namedArgs.get(key);
            }
            return ph;
          });
          return changed ? `"${replaced}"` : full;
        },
      );
    if (next === out) break;
    out = next;
  }
  return out;
}

const RUST_CFG_TEST_ITEM_KEYWORDS = new Set([
  'mod',
  'fn',
  'impl',
  'struct',
  'enum',
  'trait',
  'use',
  'const',
  'static',
  'type',
]);

function maskRustCfgTestSpans(src = '') {
  const s = String(src ?? '');
  const rawLines = s.split(/\r?\n/);
  if (!s.includes('cfg') || !s.includes('test')) {
    return { maskedLines: rawLines, maskedLineSet: new Set() };
  }
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1] ?? '';
    if (ch === '/' && next === '/') {
      const nl = s.indexOf('\n', i + 2);
      if (nl < 0) break;
      i = nl + 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < s.length && depth > 0) {
        if (s[i] === '/' && s[i + 1] === '*') {
          depth += 1;
          i += 2;
          continue;
        }
        if (s[i] === '*' && s[i + 1] === '/') {
          depth -= 1;
          i += 2;
          continue;
        }
        i += 1;
      }
      continue;
    }
    if ((ch === 'r' || (ch === 'b' && next === 'r')) && (i === 0 || !/[A-Za-z0-9_]/.test(s[i - 1]))) {
      let j = ch === 'b' ? i + 2 : i + 1;
      let hashes = 0;
      while (s[j] === '#') {
        hashes += 1;
        j += 1;
      }
      if (s[j] === '"') {
        const closeSeq = `"${'#'.repeat(hashes)}`;
        j += 1;
        const end = s.indexOf(closeSeq, j);
        i = end < 0 ? s.length : end + closeSeq.length;
        continue;
      }
    }
    if (ch === '"') {
      i += 1;
      while (i < s.length) {
        if (s[i] === '\\' && i + 1 < s.length) {
          i += 2;
          continue;
        }
        if (s[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      const cm = RUST_CHAR_LIT_RE.exec(s.slice(i));
      if (cm) {
        i += cm[0].length;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '#' && next === '[') {
      const start = i;
      let depth = 0;
      let inStr = false;
      while (i < s.length) {
        const c = s[i];
        if (inStr) {
          if (c === '\\' && i + 1 < s.length) {
            i += 2;
            continue;
          }
          if (c === '"') inStr = false;
        } else if (c === '"') {
          inStr = true;
        } else if (c === '[') {
          depth += 1;
        } else if (c === ']') {
          depth -= 1;
          i += 1;
          if (depth === 0) break;
          continue;
        }
        i += 1;
      }
      tokens.push({ kind: 'attr', text: s.slice(start, i), start, end: i });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < s.length && /[A-Za-z0-9_]/.test(s[i])) i += 1;
      tokens.push({ kind: 'ident', text: s.slice(start, i), start, end: i });
      continue;
    }
    if (ch === '{' || ch === '}' || ch === ';' || ch === '(' || ch === ')' || ch === '[' || ch === ']') {
      tokens.push({ kind: ch, start: i, end: i + 1 });
    }
    i += 1;
  }

  const spans = [];
  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    if (tok.kind !== 'attr' || tok.text.replace(/\s+/g, '') !== '#[cfg(test)]') continue;
    const spanStart = tok.start;
    let k = t + 1;
    while (k < tokens.length && tokens[k].kind === 'attr') k += 1;
    while (k < tokens.length && tokens[k].kind === 'ident') {
      const w = tokens[k].text;
      if (w === 'pub') {
        k += 1;
        if (k < tokens.length && tokens[k].kind === '(') {
          let pd = 1;
          k += 1;
          while (k < tokens.length && pd > 0) {
            if (tokens[k].kind === '(') pd += 1;
            else if (tokens[k].kind === ')') pd -= 1;
            k += 1;
          }
        }
        continue;
      }
      if (w === 'unsafe' || w === 'async' || w === 'default' || w === 'extern') {
        k += 1;
        continue;
      }
      if (
        w === 'const' &&
        k + 1 < tokens.length &&
        tokens[k + 1].kind === 'ident' &&
        (tokens[k + 1].text === 'fn' || tokens[k + 1].text === 'unsafe' || tokens[k + 1].text === 'extern')
      ) {
        k += 1;
        continue;
      }
      break;
    }
    if (k >= tokens.length || tokens[k].kind !== 'ident' || !RUST_CFG_TEST_ITEM_KEYWORDS.has(tokens[k].text)) {
      continue;
    }
    const kw = tokens[k].text;
    const semiOnly = kw === 'use' || kw === 'const' || kw === 'static' || kw === 'type';
    let spanEnd = -1;
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    for (k += 1; k < tokens.length; k += 1) {
      const tk = tokens[k];
      if (tk.kind === '(') parenDepth += 1;
      else if (tk.kind === ')') {
        if (parenDepth === 0) break;
        parenDepth -= 1;
      } else if (tk.kind === '[') bracketDepth += 1;
      else if (tk.kind === ']') {
        if (bracketDepth === 0) break;
        bracketDepth -= 1;
      } else if (tk.kind === '{') {
        braceDepth += 1;
      } else if (tk.kind === '}') {
        if (braceDepth === 0) break;
        braceDepth -= 1;
        if (!semiOnly && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
          spanEnd = tk.end;
          break;
        }
      } else if (tk.kind === ';' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        spanEnd = tk.end;
        break;
      }
    }
    if (spanEnd > spanStart) {
      spans.push([spanStart, spanEnd]);
      t = k;
    }
  }
  if (spans.length === 0) {
    return { maskedLines: rawLines, maskedLineSet: new Set() };
  }
  let out = '';
  let pos = 0;
  for (const [start, end] of spans) {
    if (start > pos) out += s.slice(pos, start);
    out += s.slice(start, end).replace(/[^\r\n]/g, ' ');
    pos = end;
  }
  if (pos < s.length) out += s.slice(pos);
  const maskedLines = out.split(/\r?\n/);
  const maskedLineSet = new Set();
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    if (maskedLines[idx] !== rawLines[idx]) maskedLineSet.add(idx + 1);
  }
  return { maskedLines, maskedLineSet };
}

function parsePatchHunksWithLineNums(patchText = '', prefix = '+') {
  const byFile = new Map();
  let current = null;
  let inHunk = false;
  let lineNo = 0;
  for (const line of String(patchText).split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      current = null;
      inHunk = false;
      lineNo = 0;
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHunk = true;
      const hm = prefix === '+' ? /\+(\d+)/.exec(line) : /-(\d+)/.exec(line);
      lineNo = hm ? Number(hm[1]) : 0;
      if (current && byFile.get(current).length > 0) byFile.get(current).push(null);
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
    if (inHunk && current) {
      if (line.startsWith(prefix)) {
        byFile.get(current).push({ line, lineNo });
        lineNo += 1;
      } else if (line.startsWith(' ')) {
        lineNo += 1;
      }
    }
  }
  return byFile;
}

function isL141BannedAddPath(file = '') {
  return L141_BANNED_ADD_PATH_RES.some((re) => re.test(file));
}

function isL141ArgsOrPluginTsv(file = '') {
  return (
    L141_PLUGIN_TSV_RE.test(file) ||
    L141_ARGS_FILE_RE.test(file) ||
    L141_HYB_ARGS_TSV_RE.test(file) ||
    L141_MODULES_TSV_RE.test(file)
  );
}

function parsePatchHunkHeadersByFile(patchText = '') {
  const byFile = new Map();
  let current = null;
  let inHunk = false;
  for (const line of String(patchText).split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      current = null;
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHunk = true;
      const hm = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hm && current) {
        byFile.get(current).push({
          bStart: Number(hm[1]),
          bCount: hm[2] === undefined ? 1 : Number(hm[2]),
          hStart: Number(hm[3]),
          hCount: hm[4] === undefined ? 1 : Number(hm[4]),
        });
      }
      continue;
    }
    if (!inHunk) {
      const hdr = parseDiffPlusHeader(line);
      if (hdr !== undefined) {
        current = hdr;
        if (current && !byFile.has(current)) byFile.set(current, []);
        continue;
      }
    }
  }
  return byFile;
}

function collectPromotedMaskedLineNums(baseMask, headMask, hunks = []) {
  if (!baseMask || !headMask || baseMask.maskedLineSet.size === 0) return [];
  const sortedHunks = [...hunks].sort((a, b) => a.bStart - b.bStart);
  const promoted = [];
  for (const bLine of baseMask.maskedLineSet) {
    let delta = 0;
    let touched = false;
    for (const h of sortedHunks) {
      if (h.bCount === 0) {
        if (h.bStart < bLine) delta += h.hCount;
      } else if (bLine >= h.bStart && bLine < h.bStart + h.bCount) {
        touched = true;
        break;
      } else if (h.bStart < bLine) {
        delta += h.hCount - h.bCount;
      }
    }
    if (touched) continue;
    const hLine = bLine + delta;
    if (hLine >= 1 && hLine <= headMask.maskedLines.length) {
      const baseMasked = baseMask.maskedLines[bLine - 1] ?? '';
      const headMasked = headMask.maskedLines[hLine - 1] ?? '';
      if (headMasked.trim() !== '' && headMasked !== baseMasked) {
        promoted.push(hLine);
      }
    }
  }
  return promoted;
}

function isL141CodeSourceFile(file = '') {
  if (/^lift\/runtime\/[^/]+\.(?:c|h|inc)$/i.test(file)) return true;
  if (/^lift\/crates\/.+\.rs$/i.test(file) && !/^lift\/crates\/[^/]+\/tests\//i.test(file)) {
    return true;
  }
  if (/^app\/src\/.+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(file)) {
    return true;
  }
  return false;
}

function extractL141ArgsTokens(file, rawLine) {
  const isPluginTsv = L141_PLUGIN_TSV_RE.test(file);
  const isHybArgsTsv = L141_HYB_ARGS_TSV_RE.test(file);
  const isModulesTsv = L141_MODULES_TSV_RE.test(file);
  const isTsv = isPluginTsv || isHybArgsTsv || isModulesTsv;
  const cleanRaw = String(rawLine ?? '').replace(/\r$/, '');
  const trimmed = cleanRaw.trim();
  if (!trimmed) return [];
  // Match actual Rust consumers: plugin.tsv (plugins.rs:245) & hyb-args.tsv (hybrid.rs:61, gen_tables.rs:69)
  // only ignore column-0 '#'; modules.tsv (gen_tables.rs:42) & *.args (gen_tables.rs:210) have NO '#' comment rule.
  if ((isPluginTsv || isHybArgsTsv) && cleanRaw.startsWith('#')) return [];
  if (isPluginTsv && cleanRaw === 'key\tguest\trole\tsha256\tsize\thook\targs\tomit') return [];
  const line = cleanRaw;
  const rowPrefix = isTsv ? `@${(cleanRaw.split('\t')[0] ?? '').trim().toLowerCase()}:` : '';
  const tokens = [];
  for (const m of line.matchAll(L141_PATCH_FLAG_RE)) {
    const flag = m[1].toLowerCase();
    const val = m[2] ? m[2].toLowerCase() : '';
    tokens.push(`${rowPrefix}${val ? `${flag}=${val}` : flag}`);
  }
  for (const m of line.matchAll(L141_RVA_LIST_RE)) {
    for (const rva of m[1].split(',')) {
      const clean = rva.trim().toLowerCase();
      if (clean) tokens.push(`${rowPrefix}rva:${clean}`);
    }
  }
  for (const m of line.matchAll(L141_OMIT_EQ_RE)) {
    for (const rva of m[1].split(',')) {
      const clean = rva.trim().toLowerCase();
      if (clean) tokens.push(`${rowPrefix}omit:${clean}`);
    }
  }
  if (isPluginTsv) {
    const cols = rawLine.split('\t');
    if (cols.length >= 6 && cols[5].trim().toLowerCase() === 'existing') {
      tokens.push(`${rowPrefix}hook:existing`);
    }
    if (cols.length >= 8) {
      const omitCol = cols[7].trim();
      if (omitCol && omitCol !== '-' && !/\bomit=0x/i.test(omitCol)) {
        const hexes = omitCol.match(L141_HEX_RE);
        if (hexes) {
          for (const h of hexes) tokens.push(`${rowPrefix}omit:${h.toLowerCase()}`);
        } else {
          tokens.push(`${rowPrefix}omit:${omitCol.toLowerCase()}`);
        }
      }
    }
  }
  return tokens;
}

function tokenizeL141FullFileLines(maskedLines = [], { isRust = false, isC = false } = {}) {
  const byLine = new Map();
  const multilineStrings = [];
  const ctx = ['code'];
  let rawHashes = 0;
  let activeSpan = null;
  const tplStack = [];
  for (let idx = 0; idx < maskedLines.length; idx += 1) {
    const lineNo = idx + 1;
    const raw = String(maskedLines[idx] ?? '');
    let code = '';
    const literals = [];
    const joinedTemplates = [];
    let curLit = '';
    let lastCode = '';
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      const next = raw[i + 1] ?? '';
      const top = ctx[ctx.length - 1];
      if (top === '"' || top === "'") {
        code += ch;
        if (ch === '\\' && i + 1 < raw.length) {
          const esc = raw[++i];
          code += esc;
          curLit += `\\${esc}`;
          if (activeSpan) activeSpan.text += `\\${esc}`;
          continue;
        }
        if (ch === '\\' && i + 1 === raw.length) {
          curLit += '\\';
          if (activeSpan) activeSpan.text += '\\';
          continue;
        }
        if (ch === top) {
          literals.push(curLit);
          curLit = '';
          ctx.pop();
          lastCode = ch;
          if (activeSpan) {
            if (lineNo > activeSpan.startLine) {
              const text = isRust
                ? activeSpan.text.replace(/\\\r?\n[ \t]*/g, '')
                : isC
                  ? activeSpan.text.replace(/\\\r?\n/g, '')
                  : activeSpan.text;
              multilineStrings.push({ startLine: activeSpan.startLine, endLine: lineNo, text, isTemplate: false });
            }
            activeSpan = null;
          }
        } else {
          curLit += ch;
          if (activeSpan) activeSpan.text += ch;
        }
        continue;
      }
      if (top === 'raw_rs') {
        code += ch;
        if (ch === '"' && raw.slice(i + 1, i + 1 + rawHashes) === '#'.repeat(rawHashes)) {
          code += '#'.repeat(rawHashes);
          literals.push(curLit);
          curLit = '';
          i += rawHashes;
          ctx.pop();
          lastCode = '"';
          if (activeSpan) {
            if (lineNo > activeSpan.startLine) {
              multilineStrings.push({
                startLine: activeSpan.startLine,
                endLine: lineNo,
                text: activeSpan.text,
                isTemplate: false,
              });
            }
            activeSpan = null;
          }
        } else {
          curLit += ch;
          if (activeSpan) activeSpan.text += ch;
        }
        continue;
      }
      if (top === '`') {
        code += ch;
        if (ch === '\\' && i + 1 < raw.length) {
          const esc = raw[++i];
          code += esc;
          curLit += `\\${esc}`;
          if (tplStack.length > 0) tplStack[tplStack.length - 1].text += `\\${esc}`;
          continue;
        }
        if (ch === '`') {
          literals.push(curLit);
          curLit = '';
          ctx.pop();
          lastCode = '`';
          const tpl = tplStack.pop();
          if (tpl) {
            if (tpl.hasInterp && tpl.text) joinedTemplates.push(tpl.text);
            if (lineNo > tpl.startLine && tpl.text) {
              multilineStrings.push({ startLine: tpl.startLine, endLine: lineNo, text: tpl.text, isTemplate: true });
            }
          }
          continue;
        }
        if (ch === '$' && next === '{') {
          literals.push(curLit);
          curLit = '';
          code += '{';
          ctx.push('tpl');
          i += 1;
          lastCode = '{';
          if (tplStack.length > 0) tplStack[tplStack.length - 1].hasInterp = true;
          continue;
        }
        curLit += ch;
        if (tplStack.length > 0) tplStack[tplStack.length - 1].text += ch;
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (isRust && (ch === 'r' || (ch === 'b' && next === 'r')) && (i === 0 || !/[A-Za-z0-9_]/.test(raw[i - 1]))) {
        const rm = /^b?r(#*)"/.exec(raw.slice(i));
        if (rm) {
          rawHashes = rm[1].length;
          code += rm[0];
          curLit = '';
          ctx.push('raw_rs');
          activeSpan = { startLine: lineNo, text: '' };
          i += rm[0].length - 1;
          continue;
        }
      }
      if (isRust && ch === "'") {
        const cm = RUST_CHAR_LIT_RE.exec(raw.slice(i));
        if (cm) {
          code += cm[0];
          i += cm[0].length - 1;
          lastCode = "'";
          continue;
        }
        code += ch;
        lastCode = ch;
        continue;
      }
      if (!isRust && !isC && ch === '/' && (lastCode === '' || '=(,[{;:?!&|+-*%^~'.includes(lastCode))) {
        let r = i + 1;
        let inCls = false;
        let closed = false;
        for (; r < raw.length; r += 1) {
          if (raw[r] === '\\' && r + 1 < raw.length) {
            r += 1;
            continue;
          }
          if (raw[r] === '[') inCls = true;
          else if (raw[r] === ']') inCls = false;
          else if (raw[r] === '/' && !inCls) {
            closed = true;
            break;
          }
        }
        if (closed) {
          const lit = raw.slice(i, r + 1);
          code += lit;
          literals.push(lit.slice(1, -1));
          i = r;
          lastCode = '/';
          continue;
        }
      }
      if (ch === '"' || (!isRust && ch === "'")) {
        code += ch;
        curLit = '';
        ctx.push(ch);
        activeSpan = { startLine: lineNo, text: '' };
        continue;
      }
      if (!isRust && !isC && ch === '`') {
        code += ch;
        curLit = '';
        ctx.push('`');
        tplStack.push({ startLine: lineNo, text: '', hasInterp: false });
        continue;
      }
      if (!isRust && !isC && ch === '{') {
        code += ch;
        ctx.push('{');
        lastCode = '{';
        continue;
      }
      if (!isRust && !isC && ch === '}' && (top === 'tpl' || top === '{')) {
        code += ch;
        ctx.pop();
        lastCode = '}';
        continue;
      }
      code += ch;
      if (!/\s/.test(ch)) lastCode = ch;
    }
    const endTop = ctx[ctx.length - 1];
    if (endTop === '`' || endTop === 'raw_rs') {
      if (curLit) literals.push(curLit);
      if (endTop === '`' && tplStack.length > 0) tplStack[tplStack.length - 1].text += '\n';
      if (endTop === 'raw_rs' && activeSpan) activeSpan.text += '\n';
    } else if (endTop === '"' || endTop === "'") {
      if (curLit) literals.push(curLit);
      const hasLineCont = /(?:^|[^\\])(?:\\\\)*\\$/.test(raw);
      if ((isRust && endTop === '"') || hasLineCont) {
        if (activeSpan) activeSpan.text += '\n';
      } else {
        ctx.pop();
        activeSpan = null;
      }
    }
    const trimmed = code.trim();
    if (trimmed || literals.length > 0 || joinedTemplates.length > 0) {
      byLine.set(lineNo, { code: trimmed, literals, joinedTemplates });
    }
  }
  return { byLine, multilineStrings };
}

function stripAndTokenizeL141CodeLines(diffLines = [], { isRust = false, isC = false } = {}) {
  const out = [];
  let inBlock = false;
  let ctx = ['code'];
  let rawHashes = 0;
  let hunkId = 0;
  let tplStack = [];
  for (const diffLine of diffLines) {
    if (diffLine === null) {
      inBlock = false;
      ctx = ['code'];
      rawHashes = 0;
      tplStack = [];
      hunkId += 1;
      continue;
    }
    const raw = String(diffLine ?? '').slice(1);
    if (
      !inBlock &&
      ctx.length === 1 &&
      /^\s*\*(?:\s|$)/.test(raw) &&
      !raw.includes('*/') &&
      !/["'`()]/.test(raw) &&
      !L141_CODE_OP_RE.test(raw)
    ) {
      continue;
    }
    let code = '';
    const literals = [];
    const joinedTemplates = [];
    let curLit = '';
    let lastCode = '';
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      const next = raw[i + 1] ?? '';
      if (inBlock) {
        if (ch === '*' && next === '/') {
          inBlock = false;
          code += ' ';
          i += 1;
        }
        continue;
      }
      const top = ctx[ctx.length - 1];
      if (top === '"' || top === "'") {
        code += ch;
        if (ch === '\\' && i + 1 < raw.length) {
          const esc = raw[++i];
          code += esc;
          curLit += `\\${esc}`;
          continue;
        }
        if (ch === top) {
          literals.push(curLit);
          curLit = '';
          ctx.pop();
          lastCode = ch;
        } else {
          curLit += ch;
        }
        continue;
      }
      if (top === 'raw_rs') {
        code += ch;
        if (ch === '"' && raw.slice(i + 1, i + 1 + rawHashes) === '#'.repeat(rawHashes)) {
          code += '#'.repeat(rawHashes);
          literals.push(curLit);
          curLit = '';
          i += rawHashes;
          ctx.pop();
          lastCode = '"';
        } else {
          curLit += ch;
        }
        continue;
      }
      if (top === '`') {
        code += ch;
        if (ch === '\\' && i + 1 < raw.length) {
          const esc = raw[++i];
          code += esc;
          curLit += `\\${esc}`;
          if (tplStack.length > 0) tplStack[tplStack.length - 1].text += `\\${esc}`;
          continue;
        }
        if (ch === '`') {
          literals.push(curLit);
          curLit = '';
          ctx.pop();
          lastCode = '`';
          const tpl = tplStack.pop();
          if (tpl && tpl.hasInterp && tpl.text) joinedTemplates.push(tpl.text);
          continue;
        }
        if (ch === '$' && next === '{') {
          literals.push(curLit);
          curLit = '';
          code += '{';
          ctx.push('tpl');
          i += 1;
          lastCode = '{';
          if (tplStack.length > 0) tplStack[tplStack.length - 1].hasInterp = true;
          continue;
        }
        curLit += ch;
        if (tplStack.length > 0) tplStack[tplStack.length - 1].text += ch;
        continue;
      }
      if (ch === '*' && next === '/') {
        code = '';
        literals.length = 0;
        joinedTemplates.length = 0;
        lastCode = '';
        i += 1;
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') {
        inBlock = true;
        code += ' ';
        i += 1;
        continue;
      }
      if (isRust && (ch === 'r' || (ch === 'b' && next === 'r')) && (i === 0 || !/[A-Za-z0-9_]/.test(raw[i - 1]))) {
        const rm = /^b?r(#*)"/.exec(raw.slice(i));
        if (rm) {
          rawHashes = rm[1].length;
          code += rm[0];
          curLit = '';
          ctx.push('raw_rs');
          i += rm[0].length - 1;
          continue;
        }
      }
      if (isRust && ch === "'") {
        const cm = RUST_CHAR_LIT_RE.exec(raw.slice(i));
        if (cm) {
          code += cm[0];
          i += cm[0].length - 1;
          lastCode = "'";
          continue;
        }
        code += ch;
        lastCode = ch;
        continue;
      }
      if (!isRust && !isC && ch === '/' && (lastCode === '' || '=(,[{;:?!&|+-*%^~'.includes(lastCode))) {
        let r = i + 1;
        let inCls = false;
        let closed = false;
        for (; r < raw.length; r += 1) {
          if (raw[r] === '\\' && r + 1 < raw.length) {
            r += 1;
            continue;
          }
          if (raw[r] === '[') inCls = true;
          else if (raw[r] === ']') inCls = false;
          else if (raw[r] === '/' && !inCls) {
            closed = true;
            break;
          }
        }
        if (closed) {
          const lit = raw.slice(i, r + 1);
          code += lit;
          literals.push(lit.slice(1, -1));
          i = r;
          lastCode = '/';
          continue;
        }
      }
      if (ch === '"' || (!isRust && ch === "'")) {
        code += ch;
        curLit = '';
        ctx.push(ch);
        continue;
      }
      if (!isRust && !isC && ch === '`') {
        code += ch;
        curLit = '';
        ctx.push('`');
        tplStack.push({ text: '', hasInterp: false });
        continue;
      }
      if (!isRust && !isC && ch === '{') {
        code += ch;
        ctx.push('{');
        lastCode = '{';
        continue;
      }
      if (!isRust && !isC && ch === '}' && (top === 'tpl' || top === '{')) {
        code += ch;
        ctx.pop();
        lastCode = '}';
        continue;
      }
      code += ch;
      if (!/\s/.test(ch)) lastCode = ch;
    }
    const endTop = ctx[ctx.length - 1];
    if (endTop === '`' || endTop === 'raw_rs') {
      if (curLit) literals.push(curLit);
      if (endTop === '`' && tplStack.length > 0) tplStack[tplStack.length - 1].text += '\n';
    } else if (endTop === '"' || endTop === "'") {
      if (curLit) literals.push(curLit);
      const hasLineCont = /(?:^|[^\\])(?:\\\\)*\\$/.test(raw);
      if (!((isRust && endTop === '"') || hasLineCont)) {
        ctx.pop();
      }
    }
    const trimmed = code.trim();
    if (trimmed || literals.length > 0 || joinedTemplates.length > 0) {
      out.push({ original: diffLine, code: trimmed, literals, joinedTemplates, hunkId });
    }
  }
  return out;
}

function extractL141CodeTargets(
  { code, literals, joinedTemplates = [] },
  { isJs = false, isC = false, isRust = false, isSsBuild = false } = {},
) {
  const decodeLit = (lit) => (isC ? decodeCLiteralEscapes(lit) : isRust ? decodeRustLiteralEscapes(lit) : lit);
  const scanLiteralsFromCode = (src, tokOpts) =>
    stripAndTokenizeL141CodeLines(
      src.split('\n').map((l) => `+${l}`),
      tokOpts,
    ).flatMap((e) => e.literals);
  const scanSinglePass = (srcCode, srcLits) => {
    const out = [];
    const emit = (tok) => out.push(tok);
    const pushM = (s, re, prefix) => {
      for (const m of s.matchAll(re)) {
        const hit = (m[1] ?? m[2] ?? '').toLowerCase();
        if (hit) emit(`${prefix}:${hit}`);
      }
    };
    const pushDll = (lit) => {
      const scanLit = stripFormatPlaceholdersForDllScan(lit);
      for (const m of scanLit.matchAll(L141_DLL_OR_VST3_LITERAL_RE)) {
        const name = m[1].toLowerCase();
        if (name.endsWith('.dll') && isAllowedWindowsSystemDll(name)) continue;
        emit(name.endsWith('.vst3') ? `vst3:${name}` : `dll:${name}`);
      }
    };
    const pushPatches = (lit) => {
      if (isSsBuild) {
        for (const m of lit.matchAll(L141_SS_BUILD_PATCH_FLAG_RE)) {
          emit(`flag:${m[1].toLowerCase()}`);
        }
        for (const m of lit.matchAll(L141_CODE_RVA_OR_OMIT_FMT_RE)) {
          emit(`fmt:${m[1].toLowerCase()}`);
        }
      }
      for (const m of lit.matchAll(L141_CODE_PATCH_FLAG_VAL_RE)) {
        emit(`flag:${m[1].toLowerCase()}=${m[2].toLowerCase()}`);
      }
      for (const m of lit.matchAll(L141_CODE_PATCH_PATH_RE)) {
        emit(`patchpath:${m[0].toLowerCase()}`);
      }
      for (const m of lit.matchAll(L141_RVA_LIST_RE)) {
        for (const rva of m[1].split(',')) {
          const clean = rva.trim().toLowerCase();
          if (clean) emit(`rva:${clean}`);
        }
      }
      for (const m of lit.matchAll(L141_OMIT_EQ_RE)) {
        for (const rva of m[1].split(',')) {
          const clean = rva.trim().toLowerCase();
          if (clean) emit(`omit:${clean}`);
        }
      }
    };
    pushM(srcCode, L141_DELPHI_CLASS_RE, 'delphi');
    pushM(srcCode, L141_TARGET_CODE_RE, 'target');
    for (const m of srcCode.matchAll(L141_CODE_PATCH_FLAG_PAIR_RE)) {
      emit(`flag:${m[1].toLowerCase()}=${m[2].toLowerCase()}`);
    }
    if (isRust) {
      out.push(...extractRustTestIncludes(srcCode));
    }
    for (const rawLit of srcLits) {
      const lit = decodeLit(rawLit);
      if (lit !== rawLit) {
        pushM(lit, L141_DELPHI_CLASS_RE, 'delphi');
        pushM(lit, L141_TARGET_CODE_RE, 'target');
      }
      const cleanLit = isSsBuild ? lit.replace(L141_SS_BUILD_GENERIC_FRUITY_RE, '') : lit;
      pushM(cleanLit, L141_FRUITY_LITERAL_RE, 'target');
      pushDll(cleanLit);
      pushPatches(cleanLit);
    }
    return out;
  };
  const mergeMaxTokens = (baseToks, extraToks) => {
    const counts = new Map();
    for (const t of baseToks) counts.set(t, (counts.get(t) ?? 0) + 1);
    for (const t of extraToks) {
      const left = counts.get(t) ?? 0;
      if (left > 0) counts.set(t, left - 1);
      else baseToks.push(t);
    }
    return baseToks;
  };
  const scanCode = isC ? collapseCAdjacentStrings(code) : code;
  const scanLits = isC && scanCode !== code ? scanLiteralsFromCode(scanCode, { isRust: false, isC: true }) : literals;
  const tokens = scanSinglePass(scanCode, scanLits);
  if (joinedTemplates.length > 0) {
    const tplToks = scanSinglePass('', joinedTemplates);
    for (const jt of joinedTemplates) {
      const dec = decodeJsEscapes(jt);
      for (const m of dec.matchAll(L141_DELPHI_CLASS_RE)) {
        const hit = (m[1] ?? '').toLowerCase();
        if (hit) tplToks.push(`delphi:${hit}`);
      }
      for (const m of dec.matchAll(L141_TARGET_CODE_RE)) {
        const hit = (m[1] ?? m[2] ?? '').toLowerCase();
        if (hit) tplToks.push(`target:${hit}`);
      }
    }
    mergeMaxTokens(tokens, tplToks);
  }
  if (isRust) {
    const collapsed = collapseRustStaticStrings(code);
    if (collapsed !== code) {
      const collapsedLits = scanLiteralsFromCode(collapsed, { isRust: true, isC: false });
      mergeMaxTokens(tokens, scanSinglePass(collapsed, collapsedLits));
    }
  }
  if (isJs) {
    const collapsed = collapseDynamicLiterals(decodeJsEscapes(code));
    if (collapsed !== code) {
      const collapsedLits = scanLiteralsFromCode(collapsed, { isRust: false, isC: false });
      mergeMaxTokens(tokens, scanSinglePass(collapsed, collapsedLits));
    }
  }
  return tokens;
}

function collectTouchedMultilineStringTokens(
  multilineStrings = [],
  hunks = [],
  side = 'head',
  lineTokenMap = new Map(),
  opts = {},
) {
  if (multilineStrings.length === 0 || hunks.length === 0) return [];
  const extras = [];
  for (const span of multilineStrings) {
    const touched = hunks.some((h) => {
      const start = side === 'head' ? h.hStart : h.bStart;
      const count = side === 'head' ? h.hCount : h.bCount;
      const end = start + Math.max(count, 1) - 1;
      return start <= span.endLine && end >= span.startLine;
    });
    if (!touched) continue;
    const spanToks = extractL141CodeTargets(
      {
        code: '',
        literals: [span.text],
        joinedTemplates: span.isTemplate ? [span.text] : [],
      },
      opts,
    );
    const dec = opts.isRust
      ? decodeRustLiteralEscapes(span.text)
      : opts.isC
        ? decodeCLiteralEscapes(span.text)
        : decodeJsEscapes(span.text);
    const extraLitToks = [];
    for (const m of dec.matchAll(L141_DELPHI_CLASS_RE)) {
      const hit = (m[1] ?? '').toLowerCase();
      if (hit) extraLitToks.push(`delphi:${hit}`);
    }
    for (const m of dec.matchAll(L141_TARGET_CODE_RE)) {
      const hit = (m[1] ?? m[2] ?? '').toLowerCase();
      if (hit) extraLitToks.push(`target:${hit}`);
    }
    const existingCounts = new Map();
    for (const t of spanToks) existingCounts.set(t, (existingCounts.get(t) ?? 0) + 1);
    for (const t of extraLitToks) {
      const left = existingCounts.get(t) ?? 0;
      if (left > 0) existingCounts.set(t, left - 1);
      else spanToks.push(t);
    }
    const lineCounts = new Map();
    for (let ln = span.startLine; ln <= span.endLine; ln += 1) {
      for (const t of lineTokenMap.get(ln) ?? []) {
        lineCounts.set(t, (lineCounts.get(t) ?? 0) + 1);
      }
    }
    const netSpanToks = [];
    for (const t of spanToks) {
      const left = lineCounts.get(t) ?? 0;
      if (left > 0) lineCounts.set(t, left - 1);
      else netSpanToks.push(t);
    }
    if (netSpanToks.length > 0) {
      extras.push({
        entry: { original: `+${span.text.replace(/\r?\n/g, ' ').trim()}` },
        tokens: netSpanToks,
      });
    }
  }
  return extras;
}

function extractL141TokensWithMultilineHunks(codeEntries = [], opts = {}) {
  const byHunk = new Map();
  const out = [];
  for (const entry of codeEntries) {
    const toks = extractL141CodeTargets(entry, opts);
    out.push({ entry, tokens: toks });
    const hid = entry.hunkId ?? 0;
    if (!byHunk.has(hid)) byHunk.set(hid, { entries: [], lineTokenCounts: new Map() });
    const bucket = byHunk.get(hid);
    bucket.entries.push(entry);
    for (const t of toks) bucket.lineTokenCounts.set(t, (bucket.lineTokenCounts.get(t) ?? 0) + 1);
  }
  for (const bucket of byHunk.values()) {
    if (bucket.entries.length < 2) continue;
    const joinedCode = bucket.entries.map((e) => e.code).join('\n');
    const joinedLits = bucket.entries.flatMap((e) => e.literals);
    const joinedToks = extractL141CodeTargets({ code: joinedCode, literals: joinedLits }, opts);
    const remCounts = new Map(bucket.lineTokenCounts);
    const extraToks = [];
    for (const t of joinedToks) {
      const left = remCounts.get(t) ?? 0;
      if (left > 0) remCounts.set(t, left - 1);
      else extraToks.push(t);
    }
    if (extraToks.length > 0) {
      out.push({ entry: bucket.entries[0], tokens: extraToks });
    }
  }
  return out;
}

function findNetNewTokens(removedItems, addedItems, extractFn) {
  const removedCounts = new Map();
  for (const item of removedItems) {
    for (const tok of extractFn(item)) {
      removedCounts.set(tok, (removedCounts.get(tok) ?? 0) + 1);
    }
  }
  const hits = [];
  for (const item of addedItems) {
    const newToks = [];
    for (const tok of extractFn(item)) {
      const left = removedCounts.get(tok) ?? 0;
      if (left > 0) removedCounts.set(tok, left - 1);
      else newToks.push(tok);
    }
    if (newToks.length > 0) hits.push({ item, tokens: [...new Set(newToks)] });
  }
  return hits;
}

// Stateful per-hunk comment stripper for added code lines (resets block-comment state on `null` hunk breaks).
// Never relies on a first-character `*` heuristic, so operator continuations (`* ctx.getImageData(...)`)
// and unary/binary leading `+` expressions (`+ ctx.getImageData(...)`) are always preserved and inspected.
function stripAddedCodeLines(diffLines = [], { isCss = false } = {}) {
  const out = [];
  let inBlock = false;
  let inTemplate = false;
  for (const diffLine of diffLines) {
    if (diffLine === null) {
      inBlock = false;
      inTemplate = false;
      continue;
    }
    const raw = String(diffLine ?? '').startsWith('+') ? String(diffLine).slice(1) : String(diffLine ?? '');
    let code = '';
    let quote = inTemplate ? '`' : '';
    let lastCode = '';
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      const next = raw[i + 1] ?? '';
      if (inBlock) {
        if (ch === '*' && next === '/') {
          inBlock = false;
          code += ' ';
          i += 1;
        }
        continue;
      }
      if (quote) {
        code += ch;
        if (ch === '\\' && i + 1 < raw.length) {
          code += raw[++i];
          continue;
        }
        if (ch === quote) {
          if (quote === '`') inTemplate = false;
          quote = '';
          lastCode = ch;
        }
        continue;
      }
      if (!isCss && ch === '/' && next === '/' && raw[i - 1] !== ':') break;
      if (ch === '/' && next === '*') {
        inBlock = true;
        code += ' ';
        i += 1;
        continue;
      }
      if (ch === '/' && (lastCode === '' || '=(,[{;:?!&|+-*%^~'.includes(lastCode))) {
        let r = i + 1;
        let inCls = false;
        let closed = false;
        for (; r < raw.length; r += 1) {
          if (raw[r] === '\\' && r + 1 < raw.length) {
            r += 1;
            continue;
          }
          if (raw[r] === '[') inCls = true;
          else if (raw[r] === ']') inCls = false;
          else if (raw[r] === '/' && !inCls) {
            closed = true;
            break;
          }
        }
        if (closed) {
          code += raw.slice(i, r + 1);
          i = r;
          lastCode = '/';
          continue;
        }
      }
      code += ch;
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        if (ch === '`') inTemplate = true;
      } else if (!/\s/.test(ch)) {
        lastCode = ch;
      }
    }
    if (quote !== '`') inTemplate = false;
    const trimmed = code.trim();
    if (trimmed) out.push({ original: diffLine, stripped: `+${trimmed}` });
  }
  return out;
}

const AUTHORIZED_GATE_EDIT_LINE_RE = /^\s*(?:<!--\s*allow-gate-edit\s*-->|allow-gate-edit)\s*$/im;
const AUTHORIZED_NATIVE_PICKER_LINE_RE = /^\s*(?:<!--\s*allow-native-file-picker\s*-->|allow-native-file-picker)\s*$/im;
const JARGON_SKIP_FILES = new Set([
  'tools/harness/diff-review.mjs',
  'tools/harness-v2/diff-review.mjs',
  'pm-work/ledger/instructions.tsv',
]);
const DOC_EXT_RE = /\.(md|txt)$/i;
const HASH_COMMENT_EXT_RE = /\.(sh|bash|ya?ml|toml|env)$/i;
const SLASH_COMMENT_EXT_RE = /\.(ts|tsx|js|mjs|cjs|rs|c|cc|cpp|h|hpp|jsonc|jq)$/i;
const AGENT_ISSUE_REF_RE = /^(?:refs\/(?:heads|remotes\/origin)\/|origin\/)?(agent\/issue-[1-9][0-9]*)$/;
const DOC_FILE_RE = /\.md$/i;
const DOC_DIR_RE = /^(?:docs|pm-work\/findings)\//;
const DOC_BASENAME_RE = /(?:^|\/)(?:README|AGENTS|CHANGELOG|LICENSE|CONTRIBUTING)(?:\.md|\.txt)?$/i;
const HASH_LINE_COMMENT_EXT_RE = /\.(?:sh|bash|ya?ml|toml|env|tsv|rb|mk|conf|ini|cfg)$/i;
const SLASH_LINE_COMMENT_EXT_RE =
  /\.(?:ts|tsx|js|mjs|cjs|rs|c|cc|cpp|h|hpp|jsonc|jq|css|scss|less|go|cs|java|kt|swift|glsl|wgsl|vert|frag|proto)$/i;
const HTML_EXT_RE = /\.html?$/i;
const EXPLICIT_NO_CODE_TASK_RE =
  /(?<!\bnot\s)\b(?:docs?-only|documentation[- ]only|findings[- ]only)\b|ドキュメントのみ|所見のみ|測定のみ|実装は無し|製品は変えない/i;
const EXPLICIT_DOC_TASK_RE =
  /(?:^|[\s(`'"[])(?:doc(?:s|umentation)?(?:\([^)]*\))?:(?=\s|$)|doc(?:s|umentation)?\s+(?:sync|update|fix|cleanup)\b|(?:sync|update|refresh|document|revise|edit|add|write)\s+(?:the\s+)?(?:docs?(?:\/|\b)|pm-work\/plan\.md\b|README(?:\.md)?\b|AGENTS(?:\.md)?\b|CHANGELOG(?:\.md)?\b|documentation\b))|ドキュメント(?:を?更新|を?同期|を?修正)/i;
const ZERO_WIDTH_FORMAT_RE = /[\u00ad\u200b-\u200f\u2060-\u206f\ufeff]/g;
const PRODUCT_CODE_TASK_RE =
  /(?:^|[\s(`'"[（【:：])(?:lift\/|ci\/|app\/(?:src|worker)(?:\/|$|[\s`'"/),.:;\]])|app\/(?:index\.html|package\.json|wrangler\.jsonc)(?=$|[\s`'"/),.:;\]])|(?:ss_[a-z0-9_]+\.c|ss-build|ss-wasmgen|ss-interp|ss-rt-rust|plugin\.tsv)\b)/;
const HARNESS_CODE_TASK_RE =
  /(?:^|[\s(`'"[（【:：])(?:tools\/(?:harness|harness-v2|e2e|perf-gate|ab|select-targets|task-accept)|guard\/|spec\/|\.github\/(?:workflows|actions)\/|pm-work\/project-bridge\/)/;

export const COINED_JP_JARGON_RULES = [
  { term: '枝', replacement: 'ブランチ', re: /(?:(?<![\p{Script=Han}])|[主親元])枝(?![\p{Script=Han}])/u },
  {
    term: '窓',
    replacement: 'ウィンドウ/ダイアログ',
    re: /(?:(?<![\p{Script=Han}])|[子親主別])窓(?![\p{Script=Han}])/u,
  },
  { term: '像', replacement: '画像/イメージ', re: /(?<![\p{Script=Han}])像(?![\p{Script=Han}])/u },
  { term: '束', replacement: 'バンドル/パック', re: /(?<![\p{Script=Han}])束(?![\p{Script=Han}])/u },
  { term: '糸', replacement: 'スレッド', re: /(?:(?<![\p{Script=Han}])|[主子別])糸(?![\p{Script=Han}])/u },
  { term: '札', replacement: 'ラベル/タグ', re: /(?<![\p{Script=Han}])札(?![\p{Script=Han}])/u },
  { term: '種', replacement: 'シード', re: /(?<![\p{Script=Han}])種(?![\p{Script=Han}])/u },
  { term: '枠', replacement: 'フレーム/領域', re: /(?<![\p{Script=Han}])枠(?![\p{Script=Han}])/u },
  { term: '鍵', replacement: 'キー/秘密鍵', re: /(?<![\p{Script=Han}])鍵(?![\p{Script=Han}])/u },
  { term: '箱', replacement: 'コンテナ/ボックス', re: /(?<![\p{Script=Han}])(?<!ゴミ)箱(?![\p{Script=Han}])/u },
];

export function normalizeAgentIssueRef(headRef = '') {
  const m = AGENT_ISSUE_REF_RE.exec(String(headRef ?? '').trim());
  return m ? m[1] : '';
}

export function isDocFile(file = '') {
  const f = String(file ?? '');
  return DOC_FILE_RE.test(f) || DOC_DIR_RE.test(f) || DOC_BASENAME_RE.test(f);
}

const SAFE_GIT_ARGS = [
  '-c',
  'diff.noprefix=false',
  '-c',
  'diff.mnemonicPrefix=false',
  '-c',
  'diff.renames=false',
  '-c',
  'core.quotePath=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.attributesFile=/dev/null',
];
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
    const ch = raw[i];
    const next = raw[i + 1] ?? '';
    if (state.inBlock) {
      if (isSlash && ch === '*' && next === '/') {
        state.inBlock = false;
        i += 1;
      } else if (isHtml && raw.startsWith('-->', i)) {
        state.inBlock = false;
        i += 2;
      }
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < raw.length) out += raw[++i];
      else if (ch === quote) quote = '';
      continue;
    }
    if (isSlash) {
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') {
        state.inBlock = true;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === '`' || (ch === "'" && !isRust)) {
        quote = ch;
        out += ch;
        continue;
      }
      if (ch === "'" && isRust) {
        const m = RUST_CHAR_LIT_RE.exec(raw.slice(i));
        if (m) {
          out += m[0];
          i += m[0].length - 1;
          continue;
        }
      }
    } else if (isHtml) {
      if (raw.startsWith('<!--', i)) {
        state.inBlock = true;
        i += 3;
        continue;
      }
    } else if (isHash) {
      if (ch === '"' || ch === "'") {
        quote = ch;
        out += ch;
        continue;
      }
      if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) break;
    }
    out += ch;
  }
  const trimmed = out.trim();
  if (!trimmed || !trimmed.replace(ZERO_WIDTH_FORMAT_RE, '').trim()) return '';
  if (
    isSlash &&
    (trimmed === '*/' ||
      (trimmed.startsWith('*') &&
        (trimmed.length === 1 || ((trimmed[1] === '/' || /\s/.test(trimmed[1])) && !/[;={}()]/.test(trimmed)))))
  ) {
    return '';
  }
  if (isIndentSensitive) return out.replace(ZERO_WIDTH_FORMAT_RE, '').replace(/[ \t]+$/g, '');
  if (!isSlash) return trimmed.replace(ZERO_WIDTH_FORMAT_RE, '').replace(/\s+/g, ' ').trim();
  let norm = '';
  let q = '';
  let seg = '';
  const flush = () => {
    if (seg) {
      norm += seg
        .replace(ZERO_WIDTH_FORMAT_RE, '')
        .replace(/\s+/g, ' ')
        .replace(/\s*([^\w\s$])\s*/g, '$1');
      seg = '';
    }
  };
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (q) {
      norm += ch;
      if (ch === '\\' && i + 1 < trimmed.length) norm += trimmed[++i];
      else if (ch === q) q = '';
      continue;
    }
    if (ch === '"' || ch === '`' || (ch === "'" && !isRust)) {
      flush();
      q = ch;
      norm += ch;
      continue;
    }
    if (ch === "'" && isRust) {
      const m = RUST_CHAR_LIT_RE.exec(trimmed.slice(i));
      if (m) {
        flush();
        norm += m[0];
        i += m[0].length - 1;
        continue;
      }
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
    const norm = stripAndNormalizeCodeLine(String(diffLine ?? '').slice(1), opts, state);
    if (norm) out.push(norm);
  }
  return out;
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
    if (kind === 'R' || kind === 'C') {
      const to = tokens[i + 2];
      if (to) entries.push({ status, kind, file: to });
      i += 1;
    } else {
      const file = tokens[i + 1];
      if (file) entries.push({ status, kind, file });
    }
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

function unquoteGitPath(raw) {
  const s = raw.replace(/\t$/, '');
  if (!s.startsWith('"') || !s.endsWith('"')) return s;
  const inner = s.slice(1, -1);
  const bytes = [];
  const escMap = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34 };
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const nxt = inner[i + 1];
      if (/^[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
        i += 3;
        continue;
      }
      if (escMap[nxt] !== undefined) {
        bytes.push(escMap[nxt]);
        i += 1;
        continue;
      }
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
    if (line.startsWith('diff --git ')) {
      current = null;
      inHunk = false;
      continue;
    }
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
    if (inHunk && current && line.startsWith(prefix)) byFile.get(current).push(line);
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
    for (const l of addedByFile.get(e.file) ?? []) {
      if (FORBIDDEN_LEGACY_COMPAT_RE.test(l)) {
        found.push({
          rule: 'no-pointless-compat-shim',
          file: e.file,
          line: l,
          message: `Re-introduced retired compatibility code in ${e.file}${tag} (L-103/L-108): ${l.slice(1).trim().slice(0, 120)}`,
        });
      } else if (POINTLESS_COMPAT_SHIM_RE.test(l)) {
        found.push({
          rule: 'no-pointless-compat-shim',
          file: e.file,
          line: l,
          message: `Backwards-compatibility shim added in ${e.file}${tag} (L-103/L-108): ${l.slice(1).trim().slice(0, 120)}`,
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
  baselineContents = null,
} = {}) {
  const violations = [];
  const warnings = [];
  const sanitizedSpec = stripAcceptVerificationSection(specText);
  const allowsGateEdit = AUTHORIZED_GATE_EDIT_LINE_RE.test(sanitizedSpec);
  const allowsNativePicker = AUTHORIZED_NATIVE_PICKER_LINE_RE.test(sanitizedSpec);

  const addedByFile = parseAddedLinesByFile(patchText);
  const removedByFile = parseRemovedLinesByFile(patchText);
  const addedHunksByFile = parsePatchLinesByFile(patchText, '+', true);
  const removedHunksByFile = parsePatchLinesByFile(patchText, '-', true);
  const addedHunksWithNumsByFile = parsePatchHunksWithLineNums(patchText, '+');
  const removedHunksWithNumsByFile = parsePatchHunksWithLineNums(patchText, '-');
  const hunkHeadersByFile = parsePatchHunkHeadersByFile(patchText);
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

  const getFileContent = (file) =>
    gatingFileContents instanceof Map
      ? gatingFileContents.get(file)
      : gatingFileContents && typeof gatingFileContents === 'object'
        ? gatingFileContents[file]
        : null;

  const newFileModeByFile = parseNewFileModesByFile(patchText);
  const addedRegressionFiles = new Set();
  const invalidAddedRegression = new Map();
  for (const e of entries) {
    if (!isAllowedNewRegressionScenario(e.file, e.kind)) continue;
    const fc = getFileContent(e.file);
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
    // 1. Block deletion of locked gating/governance files or OPFS explorer
    if (e.kind === 'D') {
      if ((PROTECTED_CORE_FILES.has(e.file) || isLockedGatingFile(e.file)) && (agentBranch || !allowsGateEdit)) {
        violations.push({
          rule: 'no-protected-deletion',
          file: e.file,
          message: `Deleted protected gating/invariant file ${e.file} without explicit allow-gate-edit authorization`,
        });
      }
    }

    // 2. Block adding/altering expectFail or expectStop in gating E2E scenarios
    if (GATING_SCENARIO_DIRS.some((d) => e.file.startsWith(d)) && e.kind !== 'D') {
      const addedHunks = splitDiffHunks(addedHunksByFile.get(e.file) ?? []);
      const removedHunks = splitDiffHunks(removedHunksByFile.get(e.file) ?? []);
      const removedPool = { expectFail: [], expectStop: [] };
      for (const rh of removedHunks) {
        const flat = stripRemovedComments(rh).replace(/\s+/g, ' ');
        for (const entry of parseExpectSuppressionTokens(flat, { strict: false, checkStr: true })) {
          if (!entry.isNull && Array.isArray(entry.tokens) && entry.tokens.length > 0) {
            removedPool[entry.key].push({ tokens: entry.tokens, used: false });
          }
        }
      }
      removedPool.expectFail.sort((a, b) => a.tokens.length - b.tokens.length);
      removedPool.expectStop.sort((a, b) => a.tokens.length - b.tokens.length);
      for (const ah of addedHunks) {
        const flat = collapseDynamicLiterals(decodeJsEscapes(ah)).replace(/\s+/g, ' ');
        const parsed = parseExpectSuppressionTokens(flat, { strict: true, checkStr: false }).filter(
          (entry) => !entry.isNull,
        );
        if (parsed.length === 0) continue;
        let allowed = true;
        for (const entry of parsed) {
          if (!Array.isArray(entry.tokens)) {
            allowed = false;
            break;
          }
          const match = removedPool[entry.key].find(
            (r) => !r.used && isMultisetSubset(entry.tokens, r.tokens, { strict: true }),
          );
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
            message: `Added expectFail/expectStop suppression inside gating scenario ${e.file}`,
          });
        }
      }
      const fc = getFileContent(e.file);
      if (fc && !compareGatingFileSuppressions(fc.baseText ?? '', fc.headText ?? '')) {
        violations.push({
          rule: 'no-gating-suppression',
          file: e.file,
          message: `Modified or added expectFail/expectStop token in gating scenario ${e.file}`,
        });
      }
    }

    // 3. OPFS File->Open invariant (forbid unrequested native file picker)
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
            message: `Unrequested native browser file picker detected in ${e.file}: ${l.slice(1).trim().slice(0, 120)}`,
          });
        }
      }
    }

    // 4. Forbid hardcoded 120 FPS reporting
    if (e.file.startsWith('app/src/') || e.file.startsWith('tools/e2e/lib/')) {
      for (const l of addedByFile.get(e.file) ?? []) {
        if (FAKE_FPS_RE.test(l)) {
          violations.push({
            rule: 'no-hardcoded-fps',
            file: e.file,
            message: `Suspicious hardcoded 120 FPS assignment in ${e.file}: ${l.slice(1).trim().slice(0, 120)}`,
          });
        }
      }
    }

    // 5. Warn on self-referential sameRunBase in perf.mjs
    if (e.file === 'tools/e2e/lib/perf.mjs') {
      for (const l of addedByFile.get(e.file) ?? []) {
        if (SELF_COMPARE_RE.test(l) && !l.includes('export const sameRunBase')) {
          warnings.push({
            rule: 'perf-pinned-baseline-preferred',
            file: e.file,
            message: 'Avoid self-referential sameRunBase in perf.mjs; prefer pinned golden baseline',
          });
        }
      }
    }

    // 6. HRN-01 / C-03: Block locked gating/governance/harness edits on agent/issue-* branches or mixed product PRs
    const regIdxFc =
      e.file === REGRESSION_INDEX_FILE && e.kind === 'M' && addedRegressionFiles.size > 0
        ? getFileContent(e.file)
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
            ? `Agent branch ${agentBranch} modifies locked governance/gating/harness file ${e.file}`
            : `Product change also modifies locked file ${e.file}; split into separate reviewed harness PR`,
      });
    }

    // 7. Coined Japanese jargon warning
    if (e.kind !== 'D' && !JARGON_SKIP_FILES.has(e.file)) {
      let fileJargonWarnings = 0;
      for (const l of addedByFile.get(e.file) ?? []) {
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

    // 10. L-106: No unauthorized custom UI, offline-mode fallbacks, or hidden DOM/HTML comments in app/index.html
    const isAppProductUi =
      e.file === 'app/index.html' || e.file === 'app/src/style.css' || e.file.startsWith('app/src/');
    const isOpfsDialogFile =
      e.file.startsWith('app/src/files/') ||
      e.file === 'app/src/ui/filedlg.ts' ||
      e.file === 'app/src/ui/loading-modal.ts';
    const strippedAddedCode =
      e.kind !== 'D' && e.file.startsWith('app/src/')
        ? stripAddedCodeLines(addedHunksByFile.get(e.file) ?? [], { isCss: e.file.endsWith('.css') })
        : [];
    if (e.kind !== 'D' && isAppProductUi) {
      if (e.file === 'app/index.html') {
        for (const l of addedByFile.get(e.file) ?? []) {
          if (hasHtmlCommentOrHidden(l)) {
            violations.push({
              rule: 'no-hidden-dom-or-html-comments',
              file: e.file,
              message: `Forbidden hidden attribute or HTML comment in ${e.file} (L-106): ${l.slice(1).trim().slice(0, 120)}`,
            });
            continue;
          }
          if (OFFLINE_MODE_RE.test(l)) {
            violations.push({
              rule: 'no-unauthorized-custom-ui-or-offline-mode',
              file: e.file,
              message: `Forbidden offline-mode UI/fallback in ${e.file} (L-106): ${l.slice(1).trim().slice(0, 120)}`,
            });
          } else if (
            UNAUTHORIZED_UI_TS_RE.test(l) ||
            (UNAUTHORIZED_UI_HTML_RE.test(l) && !APPROVED_HTML_DIALOG_RE.test(l))
          ) {
            violations.push({
              rule: 'no-unauthorized-custom-ui-or-offline-mode',
              file: e.file,
              message: `Forbidden custom UI outside explicit OPFS dialog in ${e.file} (L-106): ${l.slice(1).trim().slice(0, 120)}`,
            });
          }
        }
      } else {
        for (const { original: l, stripped: inspectLine } of strippedAddedCode) {
          if (OFFLINE_MODE_RE.test(inspectLine)) {
            violations.push({
              rule: 'no-unauthorized-custom-ui-or-offline-mode',
              file: e.file,
              message: `Forbidden offline-mode UI/fallback in ${e.file} (L-106): ${l.slice(1).trim().slice(0, 120)}`,
            });
          } else if (!isOpfsDialogFile && UNAUTHORIZED_UI_TS_RE.test(inspectLine)) {
            violations.push({
              rule: 'no-unauthorized-custom-ui-or-offline-mode',
              file: e.file,
              message: `Forbidden custom UI outside explicit OPFS dialog in ${e.file} (L-106): ${l.slice(1).trim().slice(0, 120)}`,
            });
          }
        }
      }
    }

    // 11. L-107: Zero-copy rendering invariant in app/src/
    if (e.kind !== 'D' && e.file.startsWith('app/src/')) {
      for (const { original: l, stripped: inspectLine } of strippedAddedCode) {
        if (PIXEL_COPY_RE.test(inspectLine)) {
          violations.push({
            rule: 'no-pixel-copy-boundary',
            file: e.file,
            message: `Forbidden pixel-copy API in ${e.file} (L-107): ${l.slice(1).trim().slice(0, 120)}`,
          });
        }
      }
    }

    // 12. L-104: Signature Studio naming normalization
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
          message: `Legacy product filename added/retained in ${e.file} (L-104)`,
        });
      }
      const isStrictUiFile =
        e.file === 'app/index.html' ||
        e.file === 'app/src/main.ts' ||
        e.file === 'app/src/files/explorer.ts' ||
        e.file.startsWith('app/src/ui/');
      const legacyUiBrand = ['FL', 'Studio'].join(' ');
      for (const l of addedByFile.get(e.file) ?? []) {
        const body = l.slice(1);
        if (LEGACY_FL_NAME_RE.test(body) || (isStrictUiFile && body.includes(legacyUiBrand))) {
          violations.push({
            rule: 'no-legacy-fl-naming',
            file: e.file,
            message: `Legacy product naming in ${e.file} (L-104): ${body.trim().slice(0, 120)}`,
          });
        }
      }
    }

    // 14. TST-12: Perf-gate baseline.json anti-ratchet
    if (e.file === PERF_BASELINE_PATH && e.kind !== 'D' && baselineContents && !allowsGateEdit) {
      try {
        const baseObj = baselineContents.baseText ? JSON.parse(baselineContents.baseText) : null;
        const headObj = JSON.parse(baselineContents.headText ?? '');
        const ratchet = checkBaselineRatchet(baseObj, headObj);
        if (!ratchet.ok) {
          violations.push({
            rule: 'perf-baseline-anti-ratchet',
            file: e.file,
            message: `Weakened perf-gate baseline thresholds (TST-12): ${ratchet.regressions.slice(0, 5).join('; ')}`,
          });
        }
      } catch (err) {
        violations.push({
          rule: 'perf-baseline-anti-ratchet',
          file: e.file,
          message: `Invalid JSON in ${e.file} (TST-12): ${err?.message ?? err}`,
        });
      }
    }

    // 15. L-141: Ban adding new per-function, per-DLL, or per-plugin patches (added-lines-only; deletions always allowed)
    if (e.kind !== 'D') {
      if (isL141BannedAddPath(e.file)) {
        const added = addedByFile.get(e.file) ?? [];
        if (e.kind === 'A' && added.length === 0) {
          violations.push({
            rule: 'no-per-target-patch',
            file: e.file,
            message: `Added banned per-target patch file ${e.file} (L-141)`,
          });
        } else {
          for (const l of added) {
            violations.push({
              rule: 'no-per-target-patch',
              file: e.file,
              message: `Added per-target patch line in ${e.file} (L-141): ${l.slice(1).trim().slice(0, 120)}`,
            });
          }
        }
      } else if (isL141ArgsOrPluginTsv(e.file)) {
        const removed = removedByFile.get(e.file) ?? [];
        const added = addedByFile.get(e.file) ?? [];
        for (const { item: l, tokens } of findNetNewTokens(removed, added, (dl) =>
          extractL141ArgsTokens(e.file, dl.slice(1)),
        )) {
          violations.push({
            rule: 'no-per-target-patch',
            file: e.file,
            message: `Added per-target lifter patch (${tokens.join(', ')}) in ${e.file} (L-141): ${l.slice(1).trim().slice(0, 120)}`,
          });
        }
      } else if (isL141CodeSourceFile(e.file)) {
        const isRust = /\.rs$/i.test(e.file);
        const isC = /\.(?:c|h|inc)$/i.test(e.file);
        const isJs = !isRust && !isC;
        const isSsBuild = e.file.startsWith('lift/crates/ss-build/');
        const codeOpts = { isJs, isC, isRust, isSsBuild };
        const srcFc = getFileContent(e.file);
        const headMask = srcFc?.headText !== undefined ? maskL141ExcludedSpans(srcFc.headText, { isRust, isC }) : null;
        const baseMask = srcFc?.baseText !== undefined ? maskL141ExcludedSpans(srcFc.baseText, { isRust, isC }) : null;
        const fileHunks = hunkHeadersByFile.get(e.file) ?? [];

        const buildFullFileSide = (mask, hunksWithNums, side, extraPromoted = []) => {
          const full = tokenizeL141FullFileLines(mask.maskedLines, { isRust, isC });
          const entriesForSide = [];
          let hunkId = 0;
          for (const item of hunksWithNums) {
            if (item === null) {
              hunkId += 1;
              continue;
            }
            const parsed = full.byLine.get(item.lineNo);
            if (parsed) {
              entriesForSide.push({
                original: `${side === 'head' ? '+' : '-'}${mask.maskedLines[item.lineNo - 1] ?? ''}`,
                code: parsed.code,
                literals: parsed.literals,
                joinedTemplates: parsed.joinedTemplates,
                hunkId,
                lineNo: item.lineNo,
              });
            }
          }
          if (extraPromoted.length > 0) {
            hunkId += 1;
            for (const ln of extraPromoted) {
              const parsed = full.byLine.get(ln);
              if (parsed) {
                entriesForSide.push({
                  original: `+${mask.maskedLines[ln - 1] ?? ''}`,
                  code: parsed.code,
                  literals: parsed.literals,
                  joinedTemplates: parsed.joinedTemplates,
                  hunkId,
                  lineNo: ln,
                });
              }
            }
          }
          const tokenized = extractL141TokensWithMultilineHunks(entriesForSide, codeOpts);
          const lineTokenMap = new Map();
          for (const t of tokenized) {
            const ln = t.entry.lineNo;
            if (!ln) continue;
            if (!lineTokenMap.has(ln)) lineTokenMap.set(ln, []);
            lineTokenMap.get(ln).push(...t.tokens);
          }
          const spanExtras = collectTouchedMultilineStringTokens(
            full.multilineStrings,
            fileHunks,
            side,
            lineTokenMap,
            codeOpts,
          );
          return [...tokenized, ...spanExtras];
        };

        let removedTokenized;
        let addedTokenized;
        if (headMask) {
          const promotedHeadLines = collectPromotedMaskedLineNums(baseMask, headMask, fileHunks);
          addedTokenized = buildFullFileSide(
            headMask,
            addedHunksWithNumsByFile.get(e.file) ?? [],
            'head',
            promotedHeadLines,
          );
          removedTokenized = baseMask
            ? buildFullFileSide(baseMask, removedHunksWithNumsByFile.get(e.file) ?? [], 'base')
            : extractL141TokensWithMultilineHunks(
                stripAndTokenizeL141CodeLines(removedHunksByFile.get(e.file) ?? [], { isRust, isC }),
                codeOpts,
              );
        } else {
          const removedCode = stripAndTokenizeL141CodeLines(removedHunksByFile.get(e.file) ?? [], { isRust, isC });
          const addedCode = stripAndTokenizeL141CodeLines(addedHunksByFile.get(e.file) ?? [], { isRust, isC });
          removedTokenized = extractL141TokensWithMultilineHunks(removedCode, codeOpts);
          addedTokenized = extractL141TokensWithMultilineHunks(addedCode, codeOpts);
        }
        for (const { item, tokens } of findNetNewTokens(removedTokenized, addedTokenized, (x) => x.tokens)) {
          violations.push({
            rule: 'no-per-target-patch',
            file: e.file,
            message: `Added hardcoded plugin/DLL/Delphi target check (${tokens.join(', ')}) in ${e.file} (L-141): ${item.entry.original.slice(1).trim().slice(0, 120)}`,
          });
        }
      }
    }
  }

  // 9. L-103 / L-108: Per-commit + PR-level zero backwards-compat enforcement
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
    const cAdded = parseAddedLinesByFile(c.patchText ?? '');
    for (const v of collectCompatViolations(c.entries, cAdded, c.sha ?? 'unknown')) {
      const key = `${v.file}\0${v.line.trim()}`;
      if (seenCompat.has(key)) continue;
      seenCompat.add(key);
      violations.push({ rule: v.rule, file: v.file, message: v.message });
    }
  }

  // 8. Large net deletion warning
  if (totalDeleted > 250 && totalDeleted > totalAdded * 2) {
    warnings.push({
      rule: 'large-net-deletion',
      file: '(diff)',
      message: `Large net deletion (+${totalAdded}/-${totalDeleted} lines); verify no requested functionality was removed`,
    });
  }

  // 13. Anti-divergence substance gate on agent/issue-* branches
  if (agentBranch) {
    const binaryFiles = parseBinaryFiles(numstatText, patchText);
    const taskContext = String(issueBody ?? '').trim() || sanitizedSpec.trim();
    if (entries.length === 0) {
      violations.push({
        rule: 'insufficient-substance',
        file: '(diff)',
        message: `Agent branch ${agentBranch} has zero changed files`,
      });
    } else {
      const nonDocEntries = entries.filter((e) => !isDocFile(e.file));
      const docEntries = entries.filter((e) => isDocFile(e.file));
      const hasSubstantiveNonDoc = (file) =>
        hasSubstantiveFileDelta(file, addedHunksByFile.get(file) ?? [], removedHunksByFile.get(file) ?? []);
      const hasSubstantiveDoc = (file) =>
        [...(addedByFile.get(file) ?? []), ...(removedByFile.get(file) ?? [])].some(
          (l) => l.slice(1).replace(ZERO_WIDTH_FORMAT_RE, '').trim() !== '',
        );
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
            message: `Agent branch ${agentBranch} modifies code/config files with comment-only or whitespace-only changes`,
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
            message: `Agent branch ${agentBranch} modifies only documentation files for a non-doc task`,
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
    `## Harness V3 Independent Diff Review: ${report.pass ? 'PASS' : 'BLOCKED'}`,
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
    env: {
      ...process.env,
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1',
    },
  });
}

function main(argv) {
  let base = 'origin/main';
  let head = 'HEAD';
  let specFile = null;
  let issueBodyFile = null;
  let headRef = '';
  let asJson = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base' && argv[i + 1]) base = argv[++i];
    else if (argv[i] === '--head' && argv[i + 1]) head = argv[++i];
    else if (argv[i] === '--spec' && argv[i + 1]) specFile = argv[++i];
    else if (argv[i] === '--issue-body-file' && argv[i + 1]) issueBodyFile = argv[++i];
    else if (argv[i] === '--head-ref' && argv[i + 1]) headRef = argv[++i];
    else if (argv[i] === '--json') asJson = true;
    else if (argv[i] === '--strict') {
      /* strict is default */
    } else {
      process.stderr.write(
        'usage: diff-review.mjs --base REF --head REF [--spec FILE] [--issue-body-file FILE] [--head-ref REF] [--json] [--strict]\n',
      );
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
  const patchOut = git(
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--unified=0',
    '--no-renames',
    range,
  );
  const numstatOut = git('diff', '--no-ext-diff', '--no-textconv', '--numstat', '--no-renames', '-z', range);
  const commitShas = git('rev-list', '--no-merges', `${base}..${head}`)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const commits = commitShas.map((sha) => ({
    sha,
    entries: parseStatusLinesZ(
      git(
        'diff-tree',
        '--no-ext-diff',
        '--no-textconv',
        '--no-commit-id',
        '--name-status',
        '-r',
        '--no-renames',
        '--root',
        '-z',
        sha,
      ),
    ),
    patchText: git(
      'diff-tree',
      '--no-ext-diff',
      '--no-textconv',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--no-commit-id',
      '-p',
      '--unified=0',
      '--no-renames',
      '--root',
      sha,
    ),
  }));
  const specText = specFile && existsSync(specFile) ? readFileSync(specFile, 'utf8') : '';
  const issueBody = issueBodyFile && existsSync(issueBodyFile) ? readFileSync(issueBodyFile, 'utf8') : '';
  const parsedEntries = parseStatusLinesZ(statusOut);

  let mergeBase = base;
  const gatingFileContents = new Map();
  let baselineContents = null;
  const needBase = parsedEntries.some(
    (e) =>
      e.kind !== 'D' &&
      (GATING_SCENARIO_DIRS.some((d) => e.file.startsWith(d)) ||
        e.file === PERF_BASELINE_PATH ||
        isL141CodeSourceFile(e.file)),
  );
  if (needBase) {
    try {
      mergeBase = git('merge-base', base, head).trim() || base;
    } catch {
      mergeBase = base;
    }
    for (const e of parsedEntries) {
      if (e.kind === 'D') continue;
      if (GATING_SCENARIO_DIRS.some((d) => e.file.startsWith(d))) {
        const baseText = e.kind === 'A' ? '' : git('show', `${mergeBase}:${e.file}`);
        const headText = git('show', `${head}:${e.file}`);
        const treeLine = git('ls-tree', '-z', head, '--', e.file).split('\0')[0] || '';
        const mode = treeLine.split(/\s+/)[0] || '';
        gatingFileContents.set(e.file, { baseText, headText, mode });
      } else if (e.file === PERF_BASELINE_PATH) {
        const baseText = e.kind === 'A' ? '' : git('show', `${mergeBase}:${e.file}`);
        const headText = git('show', `${head}:${e.file}`);
        baselineContents = { baseText, headText };
      } else if (isL141CodeSourceFile(e.file)) {
        const baseText = e.kind === 'A' ? '' : git('show', `${mergeBase}:${e.file}`);
        const headText = git('show', `${head}:${e.file}`);
        gatingFileContents.set(e.file, { baseText, headText });
      }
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
    baselineContents,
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
