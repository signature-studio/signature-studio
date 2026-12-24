#!/usr/bin/env node
// tools/harness/worker/route.mjs [ISSUE_JSON_FILE] [--github-output] [--repo-root DIR]
// Harness V3 worker metadata helper: detects task layer & external-extra cache groups
// (unioned with groups required by committed lift/plugins/*/plugin.tsv for engine tasks)
// and validates bridge-supplied tier/attempt.
import { appendFileSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractSingleAcceptCommand } from '../task-accept.mjs';

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const GROUP_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const POS_INT_RE = /^[1-9][0-9]*$/;
const LOCK_ROW_REF_RE = /^lock の [1-9][0-9]* 行目/;

const NON_GOALS_HEADING_RE =
  /^(?:\d+[.)]\s*)?(?:non[- ]?goals?|out[- ]?of[- ]?scope|not[- ]?in[- ]?scope|invariants?|対象外|非対象|非目標|スコープ外|やらないこと|不変条件|制約)(?:$|\s*(?:[/&・、,+|(:（—–-]|\band\b|と|および|及び))/i;
const BACKGROUND_HEADING_RE =
  /^(?:\d+[.)]\s*)?(?:background|context|premises?|prerequisites?|前提|背景)(?:$|\s*(?:[/&・、,+|(:（—–-]|\band\b|と|および|及び))/i;
// Whole-product / whole-lift prohibition clauses (no trailing exception such as "（...を除く）" or "Exception:").
const NO_PRODUCT_EDIT_RE =
  /(?:製品コード\s*[（(][^）)\n]{0,160}`?\blift\/(?:runtime\/)?`?(?![A-Za-z0-9_-]|\.[A-Za-z0-9_.])[^）)\n]{0,160}[）)](?:\s*(?:を|は|も)|(?:[、・]|\s*と\s*)(?!(?:[^\n。をはが]{0,80}(?:以外|を除)))[^\n。をはが]{1,80}?\s*(?:を|は|も))\s*(?:変えない|変更しない|触らない|編集しない|いじらない|改変しない)(?![^\n。]{0,160}(?:以外|を除))|\b(?:do\s+not|don't|never)\s+(?:modify|change|edit|touch)\s+(?:(?:the|any)\s+)?product\s+code\s*\([^)\n]{0,160}\blift\/(?:runtime\/)?(?![A-Za-z0-9_-]|\.[A-Za-z0-9_.])[^)\n]{0,160}\)(?![^\n.]{0,160}\b(?:except|exception|other\s+than|outside)\b))/i;
const NO_LIFT_EDIT_RE =
  /(?:`?\blift\/`?(?![A-Za-z0-9_-]|\.[A-Za-z0-9_.])\s*(?:の(?:コード|ソース|ファイル)|配下)?\s*(?:を|は|も)\s*(?:変えない|変更しない|触らない|編集しない|いじらない|改変しない)(?![^\n。]{0,160}(?:以外|を除))|\b(?:do\s+not|don't|never)\s+(?:modify|change|edit|touch)\s+(?:(?:the|any)\s+)?(?:`?app\/`?(?:\s*(?:,|or|and)\s*))?`?\blift\/`?(?![A-Za-z0-9_-]|\.[A-Za-z0-9_.])(?:\s+(?:code|files|sources?))?(?:[,.;)\n]|\s+(?:or|and)\b|$)(?![^\n.]{0,160}\b(?:except|exception|other\s+than|outside)\b))/i;
const EXCEPTION_NEAR_RE =
  /(?:lift\/[^\n。]{0,160}?(?:を除く|を除き|以外)|(?:を除く|を除き|\bexcept\b)[^\n.]{0,160}?lift\/|\bexceptions?\s*:)/i;
// Must stay synchronized with all non-lift/ HRN-14 inputs in tools/harness/bundle-cache-key.sh.
// Root-relative paths only (never match nested dirs like spec/ci/ or prose like "user inputs/outputs").
const NON_LIFT_ENGINE_RE =
  /\b(?:ss-build|ss-wasmgen|ss-interp|ss-rt-rust)\b|(?<![A-Za-z0-9_./\\-])(?:\.\/)?(?:(?:ci|inputs)\/(?:(?![A-Za-z0-9_-])|[A-Za-z0-9_.*-]+(?:\/[A-Za-z0-9_.*-]+)*\.[a-z0-9]{1,8}(?![A-Za-z0-9_/-]|\.[A-Za-z0-9_]))|(?:app\/scripts|app\/src\/bundle|tools\/external-inputs|tools\/plugin-layout)\/|tools\/(?:installer-[A-Za-z0-9_.-]+\.mjs|place-plugin-dlls\.mjs|harness\/(?:run-engine-[A-Za-z0-9_.-]+\.sh|extract-[A-Za-z0-9_.-]+\.sh|bundle-cache-key\.sh|verify-engine-bundle\.sh))(?![A-Za-z0-9_/-]|\.[A-Za-z0-9_])|\.github\/(?:workflows\/ci\.yml(?![A-Za-z0-9_/-]|\.[A-Za-z0-9_])|actions\/setup-engine-[A-Za-z0-9_.-]+\/))/;
const LIFT_CODE_RE = /\blift\/|ss_[a-z0-9_]+\.c/;
const ACCEPT_ENGINE_RE = /\b(?:ss-build|cargo)\b/;

function scanMarkdownLines(body = '', { stripHeadingRe = null, stripFences = false } = {}) {
  const lines = String(body ?? '').split(/\r?\n/);
  const kept = [];
  let fenceChar = '';
  let fenceLen = 0;
  let skipLevel = 0;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (fenceChar) {
      const closeRe = fenceChar === '`' ? /^`+\s*$/ : /^~+\s*$/;
      if (trimmed.startsWith(fenceChar) && closeRe.test(trimmed) && trimmed.trimEnd().length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
      if (!skipLevel && !stripFences) kept.push(line);
      continue;
    }
    const openFence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (openFence) {
      fenceChar = openFence[1][0];
      fenceLen = openFence[1].length;
      if (!skipLevel && !stripFences) kept.push(line);
      continue;
    }
    if (stripHeadingRe) {
      const heading = /^(#{1,6})\s+(\S.*)$/.exec(trimmed);
      if (heading) {
        const level = heading[1].length;
        let title = heading[2].trimEnd();
        let hashEnd = title.length;
        while (hashEnd > 0 && title[hashEnd - 1] === '#') hashEnd--;
        if (hashEnd === 0 || title[hashEnd - 1] === ' ' || title[hashEnd - 1] === '\t') {
          title = title.slice(0, hashEnd).trimEnd();
        }
        if (skipLevel && level <= skipLevel) {
          skipLevel = 0;
        }
        if (!skipLevel && stripHeadingRe.test(title)) {
          skipLevel = level;
          continue;
        }
      }
    }
    if (!skipLevel) kept.push(line);
  }
  return kept.join('\n');
}

export function stripNonGoalsSections(body = '') {
  return scanMarkdownLines(body, { stripHeadingRe: NON_GOALS_HEADING_RE, stripFences: false });
}

function assertNoSymlinkDir(dirPath, label) {
  let st;
  try {
    st = lstatSync(dirPath);
  } catch (err) {
    throw new Error(`route: missing ${label}: ${dirPath}`, { cause: err });
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`route: invalid or symlinked ${label}: ${dirPath}`);
  }
}

function assertRegularFile(filePath, label) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    throw new Error(`route: missing ${label}: ${filePath}`, { cause: err });
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`route: invalid or symlinked ${label}: ${filePath}`);
  }
}

function parseExternalExtraManifest(manifestPath) {
  assertRegularFile(manifestPath, 'external-extra manifest');
  const groups = [];
  const seenGroup = new Set();
  const seenSlug = new Set();
  const normOwner = new Map();
  const instGroup = new Map();
  const extraKeys = new Set();

  for (const rawLine of readFileSync(manifestPath, 'utf8').split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length !== 5 || !cols[4]) {
      throw new Error(`route: malformed external-extra.tsv row (expected 5 TAB fields): ${line}`);
    }
    const [slug, group, r2Key, sizeBytes] = cols;
    if (!GROUP_NAME_RE.test(slug) || seenSlug.has(slug)) {
      throw new Error(`route: invalid or duplicate slug in external-extra.tsv: ${slug}`);
    }
    seenSlug.add(slug);
    if (!GROUP_NAME_RE.test(group) || group === 'any') {
      throw new Error(`route: invalid group name in external-extra.tsv: ${group}`);
    }
    if (!r2Key.startsWith('installers/') || r2Key.includes('..') || r2Key.endsWith('/')) {
      throw new Error(`route: invalid r2_key in external-extra.tsv: ${r2Key}`);
    }
    if (!POS_INT_RE.test(sizeBytes)) {
      throw new Error(`route: invalid size_bytes in external-extra.tsv: ${sizeBytes}`);
    }
    const norm = group.replace(/-/g, '_');
    if (normOwner.has(norm) && normOwner.get(norm) !== group) {
      throw new Error(`route: colliding group key ${norm} in external-extra.tsv: ${normOwner.get(norm)} vs ${group}`);
    }
    normOwner.set(norm, group);
    const base = r2Key.slice(r2Key.lastIndexOf('/') + 1);
    if (!base || base === '.' || base === '..' || instGroup.has(base)) {
      throw new Error(`route: invalid or duplicate installer basename in external-extra.tsv: ${r2Key}`);
    }
    if (!seenGroup.has(group)) {
      seenGroup.add(group);
      groups.push(group);
    }
    instGroup.set(base, group);
    extraKeys.add(r2Key);
  }

  if (groups.length === 0 || instGroup.size === 0) {
    throw new Error(`route: no valid group rows in external-extra.tsv: ${manifestPath}`);
  }
  return { groups, instGroup, extraKeys };
}

function parseCoreInstallers(corePath, { extraKeys, instGroup }) {
  assertRegularFile(corePath, 'external-installers list');
  const coreKeys = new Set();
  const coreBasenames = new Set();

  for (const rawLine of readFileSync(corePath, 'utf8').split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line || line.startsWith('#')) continue;
    if (!line.startsWith('installers/') || line.includes('..') || line.endsWith('/') || line.includes('\t')) {
      throw new Error(`route: invalid installer key in external-installers.txt: ${line}`);
    }
    const base = line.slice(line.lastIndexOf('/') + 1);
    if (!base || base === '.' || base === '..') {
      throw new Error(`route: invalid installer basename in external-installers.txt: ${line}`);
    }
    if (coreKeys.has(line) || coreBasenames.has(base)) {
      throw new Error(`route: duplicate installer in external-installers.txt: ${line}`);
    }
    if (extraKeys.has(line) || instGroup.has(base)) {
      throw new Error(`route: installer appears in both external-installers.txt and external-extra.tsv: ${line}`);
    }
    coreKeys.add(line);
    coreBasenames.add(base);
  }

  if (coreKeys.size === 0) {
    throw new Error(`route: no valid installer keys in external-installers.txt: ${corePath}`);
  }
  return { coreKeys, coreBasenames };
}

function parseExternalPluginsIndex(extPluginsPath, { instGroup, coreBasenames }) {
  assertRegularFile(extPluginsPath, 'external-plugins manifest');
  const lines = readFileSync(extPluginsPath, 'utf8').split('\n');
  const headerLine = (lines[0] ?? '').replace(/\r$/, '');
  const headerCols = headerLine.split('\t');
  if (headerCols.length !== 10 || headerCols[9].toLowerCase() !== 'sha256') {
    throw new Error(`route: malformed header in external-plugins.tsv: ${extPluginsPath}`);
  }

  const pairGroups = new Map();
  const corePairs = new Set();
  const unmappedPairs = new Map();
  const sizesBySha = new Map();

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i].replace(/\r$/, '');
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length !== 10) {
      throw new Error(`route: malformed row ${i + 1} in external-plugins.tsv (expected 10 TAB fields)`);
    }
    const installerCol = cols[1];
    const size = cols[4];
    const sha = cols[9].toLowerCase();
    if (!SHA256_RE.test(sha) || !POS_INT_RE.test(size)) {
      throw new Error(`route: malformed sha256 or size on row ${i + 1} in external-plugins.tsv`);
    }

    const pairKey = `${sha}\t${size}`;
    if (!sizesBySha.has(sha)) sizesBySha.set(sha, new Set());
    sizesBySha.get(sha).add(size);

    const group = instGroup.get(installerCol);
    if (group) {
      if (!pairGroups.has(pairKey)) pairGroups.set(pairKey, new Set());
      pairGroups.get(pairKey).add(group);
    } else if (coreBasenames.has(installerCol) || LOCK_ROW_REF_RE.test(installerCol)) {
      corePairs.add(pairKey);
    } else if (!unmappedPairs.has(pairKey)) {
      unmappedPairs.set(pairKey, installerCol);
    }
  }

  return { pairGroups, corePairs, unmappedPairs, sizesBySha };
}

function resolveCommittedExternalGroups(repoRoot = DEFAULT_REPO_ROOT) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) {
    throw new Error(`route: invalid repoRoot ${JSON.stringify(repoRoot)}`);
  }
  const root = resolve(repoRoot);
  let rootStat;
  try {
    rootStat = statSync(root);
  } catch (err) {
    throw new Error(`route: missing repoRoot: ${root}`, { cause: err });
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`route: repoRoot is not a directory: ${root}`);
  }

  const ciDir = join(root, 'ci');
  const inputsDir = join(root, 'inputs');
  const liftDir = join(root, 'lift');
  const pluginsDir = join(liftDir, 'plugins');
  assertNoSymlinkDir(ciDir, 'ci directory');
  assertNoSymlinkDir(inputsDir, 'inputs directory');
  assertNoSymlinkDir(liftDir, 'lift directory');
  assertNoSymlinkDir(pluginsDir, 'plugins directory');

  const manifest = parseExternalExtraManifest(join(ciDir, 'external-extra.tsv'));
  const core = parseCoreInstallers(join(ciDir, 'external-installers.txt'), manifest);
  const index = parseExternalPluginsIndex(join(inputsDir, 'external-plugins.tsv'), {
    instGroup: manifest.instGroup,
    coreBasenames: core.coreBasenames,
  });

  const neededSet = new Set();
  const entries = readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new Error(`route: symlinked plugin entry rejected: ${join(pluginsDir, entry.name)}`);
    }
    if (!entry.isDirectory()) continue;
    const tsvPath = join(pluginsDir, entry.name, 'plugin.tsv');
    let tsvStat;
    try {
      tsvStat = lstatSync(tsvPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    if (tsvStat.isSymbolicLink() || !tsvStat.isFile()) {
      throw new Error(`route: invalid or symlinked plugin.tsv rejected: ${tsvPath}`);
    }

    let seenHeader = false;
    for (const rawLine of readFileSync(tsvPath, 'utf8').split('\n')) {
      const line = rawLine.replace(/\r$/, '');
      if (!line || /^\s*$/.test(line) || line.startsWith('#')) continue;
      const cols = line.split('\t');
      if (!seenHeader) {
        if (cols[0] !== 'key' || cols[1] !== 'guest' || cols.length < 5) {
          throw new Error(`route: malformed plugin.tsv header in ${tsvPath}`);
        }
        seenHeader = true;
        continue;
      }
      if (cols.length < 5 || !cols[0] || !cols[1]) {
        throw new Error(`route: malformed plugin.tsv row in ${tsvPath}`);
      }
      const sha = cols[3].toLowerCase();
      const size = cols[4];
      if (!SHA256_RE.test(sha) || !POS_INT_RE.test(size)) {
        throw new Error(`route: malformed sha256 or size in ${tsvPath}: ${cols[0]}`);
      }
      const pairKey = `${sha}\t${size}`;
      if (index.unmappedPairs.has(pairKey)) {
        throw new Error(
          `route: committed plugin ${entry.name}/plugin.tsv (${cols[0]}) maps to undeclared installer ${index.unmappedPairs.get(pairKey)}`,
        );
      }
      const matchedGroups = index.pairGroups.get(pairKey);
      if (matchedGroups) {
        for (const g of matchedGroups) neededSet.add(g);
      } else if (!index.corePairs.has(pairKey) && index.sizesBySha.has(sha)) {
        throw new Error(
          `route: external binary size mismatch in ${entry.name}/plugin.tsv (${cols[0]}): sha256=${sha} size=${size}`,
        );
      }
    }
    if (!seenHeader) {
      throw new Error(`route: empty or headerless plugin.tsv: ${tsvPath}`);
    }
  }

  return {
    declaredGroups: manifest.groups,
    committedGroups: manifest.groups.filter((g) => neededSet.has(g)),
  };
}

export function detectCommittedExternalGroups(repoRoot = DEFAULT_REPO_ROOT) {
  return resolveCommittedExternalGroups(repoRoot).committedGroups;
}

export const EXTERNAL_EXTRA_GROUPS = Object.freeze(
  parseExternalExtraManifest(join(DEFAULT_REPO_ROOT, 'ci', 'external-extra.tsv')).groups,
);

const EXTERNAL_EXTRA_GROUP_TEXT_MATCHERS = new Map([
  [
    'small',
    /\b(?:fresh\s*air|gclip|maim|valhalla\s*(?:room|freq\s*echo|space\s*modulator|supermassive)|sylenth1?|sublab\s*xl)\b|\bxynth[\s_-]+(?:audio[\s_-]+)?chroma\b|(?<!razer[\s_-])\bchroma(?:\.vst3(?:\.zip)?|[\s_-]+(?:vst[23]?|plugin|installer|プラグイン|外部|統合))/i,
  ],
  ['massive-xl', /\bmassive\s*xl\b/i],
  [
    'kilohearts',
    /\bkilohearts\b|\bheartcore\b|\bkhs(?:[\s_-]|$)|\b(?:carve\s*eq|disperser|faturator|multipass|phase\s*plant|slice\s*eq|snap\s*heap)\b/i,
  ],
  [
    'bundles',
    /\b(?:fab\s*filter|pro-(?:q\s*\d+|l\s*2|c\s*2|mb|r\s*2|ds)|kickstart\s*2|u-?he[\s_-]*(?:(?:all\s*)?effects|satin|presswerk|twangstrom|colour\s*copy|filterscape|uhbik|protoverb|bundle|installer|plugin|vst[23]?|プラグイン|バンドル|外部|統合)|presswerk|twangstrom|colour\s*copy|filterscape|uhbik|protoverb|aom\s+(?:total\s+bundle|invisible\s+limiter|tranquilizr|stereo\s+imager|cyclic\s+panner|sakura\s+dither|wave\s+shredder|nu\s+compressor|koko\s+filter))\b|(?<![a-z0-9])a\.o\.m\.?(?![a-z0-9])/i,
  ],
  [
    'softube',
    /\b(?:softube|amp\s*room(?:\s*cab\s*loader)?|amproomcabloader|flow\s*mixing\s*suite|loadir|saturation\s*knob|volume\s*pan\s*utility)\b/i,
  ],
]);

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function detectExternalGroups(issue = {}, { declaredGroups = EXTERNAL_EXTRA_GROUPS } = {}) {
  const text = `${issue?.title ?? ''}\n${stripNonGoalsSections(issue?.body ?? '')}`;
  const groups = [];
  for (const group of declaredGroups) {
    const textRe = EXTERNAL_EXTRA_GROUP_TEXT_MATCHERS.get(group);
    const pathRe = new RegExp(`(?<![a-z0-9-])external-extra/${escapeRegExp(group)}(?![a-z0-9-])`, 'i');
    if ((textRe && textRe.test(text)) || pathRe.test(text)) groups.push(group);
  }
  return groups;
}

function stripLiftProhibitionClauses(text = '') {
  return String(text ?? '')
    .replace(new RegExp(NO_PRODUCT_EDIT_RE.source, 'gi'), '')
    .replace(new RegExp(NO_LIFT_EDIT_RE.source, 'gi'), '');
}

export function detectLayer(issue = {}) {
  const labels = new Set((issue?.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean));
  const title = String(issue?.title ?? '');
  const strippedBody = stripNonGoalsSections(issue?.body ?? '');
  const proseBody = scanMarkdownLines(strippedBody, { stripFences: true });
  const text = `${title}\n${strippedBody}`;
  const accept = extractSingleAcceptCommand(issue?.body ?? '');
  const acceptCmd = accept.ok ? accept.cmd : '';
  const hasEngineLabel =
    labels.has('lift') ||
    labels.has('runtime') ||
    labels.has('plugin-builtin') ||
    labels.has('plugin-external') ||
    labels.has('audio');
  const hasUnqualifiedLiftBan =
    !hasEngineLabel &&
    !ACCEPT_ENGINE_RE.test(acceptCmd) &&
    !EXCEPTION_NEAR_RE.test(proseBody) &&
    (NO_PRODUCT_EDIT_RE.test(proseBody) || NO_LIFT_EDIT_RE.test(proseBody));
  // When an unqualified whole-lift prohibition is present, only background/context sections
  // (## 前提 / ## 背景) and the prohibition clauses themselves are excluded from LIFT_CODE_RE.
  // Any explicit lift/ or ss_*.c mention in the title, unheaded body, or requirements still routes to engine.
  const liftScanText = hasUnqualifiedLiftBan
    ? `${title}\n${stripLiftProhibitionClauses(scanMarkdownLines(strippedBody, { stripHeadingRe: BACKGROUND_HEADING_RE, stripFences: false }))}`
    : text;
  const touchesLift =
    hasEngineLabel ||
    ACCEPT_ENGINE_RE.test(acceptCmd) ||
    NON_LIFT_ENGINE_RE.test(text) ||
    LIFT_CODE_RE.test(liftScanText);
  const touchesApp = labels.has('ui') || labels.has('app') || /\bapp\/(src|index\.html|worker)/.test(text);
  if (touchesLift) return 'engine';
  if (touchesApp) return 'app';
  return 'harness';
}

export function buildBudgetNote(tier, reason = '') {
  if (tier === 'slow') {
    return 'LAST-RESORT OPENCODE_MODEL_SLOW single-shot (read .handoff.md first, resolve exact root cause in minimal turns)';
  }
  if (String(reason ?? '').trim() === 'merge-conflict') {
    return 'OPENCODE_MODEL merge-conflict resolution (rebase/resolve conflicts cleanly without escalating)';
  }
  return 'OPENCODE_MODEL primary budget (scoped diff, verify empirically on current HEAD)';
}

export function buildWorkerRoute({
  issue = {},
  tier = 'primary',
  attempt = 1,
  reason = '',
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const cleanTier = String(tier ?? '').trim();
  if (cleanTier !== 'primary' && cleanTier !== 'slow') {
    throw new Error(`route: invalid model_tier ${JSON.stringify(tier)} (expected "primary" or "slow")`);
  }
  const attemptNum = Number(attempt);
  if (!Number.isSafeInteger(attemptNum) || attemptNum < 1 || attemptNum > 99) {
    throw new Error(`route: invalid attempt ${JSON.stringify(attempt)} (expected integer 1..99)`);
  }
  const cleanReason = String(reason ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  const layer = detectLayer(issue);
  let externalGroups = [];
  if (layer === 'engine') {
    const { declaredGroups, committedGroups } = resolveCommittedExternalGroups(repoRoot);
    const wanted = new Set([...detectExternalGroups(issue, { declaredGroups }), ...committedGroups]);
    externalGroups = declaredGroups.filter((g) => wanted.has(g));
  }
  return {
    tier: cleanTier,
    attempt: attemptNum,
    failedAttempts: attemptNum - 1,
    layer,
    externalGroups,
    budgetNote: buildBudgetNote(cleanTier, cleanReason),
    reason: cleanReason,
  };
}

function main(argv) {
  let issueFile = '';
  let writeGhOut = false;
  let repoRoot = DEFAULT_REPO_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--github-output') writeGhOut = true;
    else if (arg === '--repo-root') {
      if (i + 1 >= argv.length || !argv[i + 1]) {
        process.stderr.write('usage: route.mjs [ISSUE_JSON_FILE] [--github-output] [--repo-root DIR]\n');
        return 2;
      }
      repoRoot = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--repo-root=')) {
      const val = arg.slice('--repo-root='.length);
      if (!val) {
        process.stderr.write('usage: route.mjs [ISSUE_JSON_FILE] [--github-output] [--repo-root DIR]\n');
        return 2;
      }
      repoRoot = val;
    } else if (!issueFile) issueFile = arg;
    else {
      process.stderr.write('usage: route.mjs [ISSUE_JSON_FILE] [--github-output] [--repo-root DIR]\n');
      return 2;
    }
  }
  const raw = !issueFile || issueFile === '-' ? readFileSync(0, 'utf8') : readFileSync(issueFile, 'utf8');
  const issue = JSON.parse(raw);
  const route = buildWorkerRoute({
    issue,
    tier: process.env.MODEL_TIER ?? 'primary',
    attempt: process.env.ATTEMPT ?? '1',
    reason: process.env.DISPATCH_REASON ?? '',
    repoRoot,
  });
  if (writeGhOut) {
    const outPath = process.env.GITHUB_OUTPUT || '';
    if (!outPath) {
      process.stderr.write('route: GITHUB_OUTPUT is required with --github-output\n');
      return 2;
    }
    const lines = [
      `tier=${route.tier}`,
      `attempt=${route.attempt}`,
      `failed_attempts=${route.failedAttempts}`,
      `layer=${route.layer}`,
      `external_groups=${route.externalGroups.join(',')}`,
      `budget=${route.budgetNote}`,
    ];
    appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
  }
  process.stdout.write(`${JSON.stringify(route)}\n`);
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
