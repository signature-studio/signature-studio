#!/usr/bin/env node
// tools/harness-v2/diff-review.mjs --base REF --head REF [--spec FILE] [--json] [--strict]
// Independent automated Diff-Reviewer Gate:
// Stops unrequested destructive changes (e.g., #1481 replacing OPFS with native file picker),
// test/gate tampering (adding expectFail/expectStop to gating suites or deleting tests),
// fake FPS/metric hardcoding, and out-of-scope edits before any PR can merge to main.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROTECTED_GATING_DIRS = [
  'tools/e2e/scenarios/smoke/',
  'tools/e2e/scenarios/regression/',
  'guard/',
  '.github/actions/',
];
const PROTECTED_CORE_FILES = [
  'spec/guard.test.sh',
  'spec/workflow.test.sh',
  'tools/e2e/judge.jq',
  'tools/perf-gate/baseline.json',
  'tools/perf-gate/run.mjs',
  'tools/perf-gate/eval.mjs',
  'app/src/files/explorer.ts',
];

const EXPECT_SUPPRESS_RE = /^\+[^+].*\b(expectFail|expectStop)\s*:(?!\s*null\b)/;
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

export function parseAddedLinesByFile(patchText) {
  const byFile = new Map();
  let current = null;
  for (const line of String(patchText).split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      current = line.slice(6);
      if (!byFile.has(current)) byFile.set(current, []);
      continue;
    }
    if (line.startsWith('+++ /dev/null')) {
      current = null;
      continue;
    }
    if (current && line.startsWith('+') && !line.startsWith('+++')) {
      byFile.get(current).push(line);
    }
  }
  return byFile;
}

export function parseRemovedLinesByFile(patchText) {
  const byFile = new Map();
  let current = null;
  for (const line of String(patchText).split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      current = line.slice(6);
      if (!byFile.has(current)) byFile.set(current, []);
      continue;
    }
    if (line.startsWith('+++ /dev/null')) {
      current = null;
      continue;
    }
    if (current && line.startsWith('-') && !line.startsWith('---')) {
      byFile.get(current).push(line);
    }
  }
  return byFile;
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

export function reviewDiff({ entries = [], patchText = '', specText = '', numstatText = '', commits = [] } = {}) {
  const violations = [];
  const warnings = [];
  const specLower = String(specText).toLowerCase();
  const allowsGateEdit = /allow-gate-edit|harness-v2|guard\/|spec\/workflow\.test\.sh/.test(specLower);
  const allowsNativePicker = /allow-native-file-picker|showopenfilepicker/.test(specLower);

  const addedByFile = parseAddedLinesByFile(patchText);
  const removedByFile = parseRemovedLinesByFile(patchText);

  let totalAdded = 0;
  let totalDeleted = 0;
  for (const line of String(numstatText).split(/\r?\n/)) {
    const m = /^(\d+)\t(\d+)\t(.+)$/.exec(line);
    if (!m) continue;
    totalAdded += Number(m[1]);
    totalDeleted += Number(m[2]);
  }

  for (const e of entries) {
    // 1. Block deletion of gating scenarios, core specs, guards, or OPFS file manager
    if (e.kind === 'D') {
      const isProtectedDir = PROTECTED_GATING_DIRS.some((d) => e.file.startsWith(d));
      const isProtectedFile = PROTECTED_CORE_FILES.includes(e.file);
      if ((isProtectedDir || isProtectedFile) && !allowsGateEdit) {
        violations.push({
          rule: 'no-protected-deletion',
          file: e.file,
          message: `Deleted protected gating/invariant file ${e.file} without explicit allow-gate-edit authorization`,
        });
      }
    }

    // 2. Block adding expectFail / expectStop to gating smoke or regression scenarios
    if ((e.file.startsWith('tools/e2e/scenarios/smoke/') || e.file.startsWith('tools/e2e/scenarios/regression/')) && e.kind !== 'D') {
      const added = addedByFile.get(e.file) ?? [];
      for (const l of added) {
        if (EXPECT_SUPPRESS_RE.test(l)) {
          violations.push({
            rule: 'no-gating-suppression',
            file: e.file,
            message: `Added expectFail/expectStop suppression inside gating scenario ${e.file}: ${l.slice(1).trim().slice(0, 120)}`,
          });
        }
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

    // 6. Product PR modifying guard/, .github/workflows/, or tools/perf-gate/ without authorization (L-105)
    const touchesProduct = entries.some((x) => x.file.startsWith('app/') || x.file.startsWith('lift/'));
    if (
      touchesProduct &&
      (e.file.startsWith('guard/') || e.file.startsWith('.github/workflows/') || e.file.startsWith('tools/perf-gate/')) &&
      !allowsGateEdit
    ) {
      violations.push({
        rule: 'no-self-grading-guard-edit',
        file: e.file,
        message: `Product change also modifies guard/workflow/perf-gate file ${e.file}; split into separate reviewed harness PR`,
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
    const cEntries = c.entries ?? parseStatusLines(c.statusText ?? '');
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
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function main(argv) {
  let base = 'origin/main';
  let head = 'HEAD';
  let specFile = null;
  let asJson = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--base' && argv[i + 1]) base = argv[++i];
    else if (argv[i] === '--head' && argv[i + 1]) head = argv[++i];
    else if (argv[i] === '--spec' && argv[i + 1]) specFile = argv[++i];
    else if (argv[i] === '--json') asJson = true;
    else if (argv[i] === '--strict') { /* strict is default */ }
    else {
      process.stderr.write('usage: diff-review.mjs --base REF --head REF [--spec FILE] [--json] [--strict]\n');
      return 2;
    }
  }
  const range = `${base}...${head}`;
  const statusOut = git('diff', '--name-status', '--no-renames', range);
  const patchOut = git('diff', '--unified=0', '--no-renames', range);
  const numstatOut = git('diff', '--numstat', '--no-renames', range);
  const commitShas = git('rev-list', '--no-merges', `${base}..${head}`)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const commits = commitShas.map((sha) => ({
    sha,
    statusText: git('diff-tree', '--no-commit-id', '--name-status', '-r', '--no-renames', '--root', sha),
    patchText: git('diff-tree', '--no-commit-id', '-p', '--unified=0', '--no-renames', '--root', sha),
  }));
  const specText = specFile && existsSync(specFile) ? readFileSync(specFile, 'utf8') : '';
  const report = reviewDiff({
    entries: parseStatusLines(statusOut),
    patchText: patchOut,
    numstatText: numstatOut,
    specText,
    commits,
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
