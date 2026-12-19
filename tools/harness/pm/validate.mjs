// tools/harness/pm/validate.mjs
// Harness V3 PM plan validator (strict canonical camelCase schema — zero legacy snake_case fallbacks per L-103/L-108):
// - Unified HRN-04 / GHS-07 strict accept enforcement on ALL filed/split/promoted tasks
// - HRN-01 locked target path rejection (normalizes markdown emphasis & full-width punctuation; default-deny exemption)
// - Reserved harness-v3 / project-bridge comment marker rejection (allowing only exact PM_MARKER in body)
// - Trusted author + Task issueType enforcement for unblocks, splits, and decompose targets
// - Split prerequisite inheritance, protected pm-decomposed prereq preservation, and fail-closed truncation checks
// - Total creation budget cap across issues + splits[*].replacements (GHS-12)
// - blockedByLocal index validation for same-plan prerequisite edges
// - Strict entity/title n-gram dedup against open issues, closed issues, open PRs, and intra-plan duplicates
// - L-104 legacy product naming rejection
import { isLockedGatingTarget } from '../constants.mjs';
import { LEGACY_FL_NAME_RE } from '../diff-review.mjs';
import { extractJsonBlock } from '../llm-review.mjs';
import { extractSingleAcceptCommand, validateAcceptCommand } from '../task-accept.mjs';
import { validateClientErrorActions } from './client-error.mjs';
import {
  MAX_DECOMPOSE_PER_ISSUE,
  MAX_ISSUES_PER_DECOMPOSE,
  MAX_ISSUES_PER_RUN,
  MAX_SPLITS_PER_RUN,
  MAX_UNBLOCKS_PER_RUN,
} from './collect.mjs';

export const TITLE_DUP_THRESHOLD = 0.65;
export const HIGH_TITLE_DUP_THRESHOLD = 0.82;
export const COMPOSITE_DUP_THRESHOLD = 0.7;
export const MAX_GITHUB_ISSUE_BODY_CHARS = 65536;
export const VALID_SIZES = Object.freeze(['S', 'M', 'L', 'XL']);

const FULLWIDTH_AND_DELIM_RE = /[、，；：（）【】「」『』|]/g;
const WORKER_BRANCH_ISSUE_RE = /^agent\/issue-([1-9][0-9]*)$/;
const ALLOWED_SPLIT_STATUSES = new Set(['Backlog', 'Ready']);
export const MIN_STALLED_IN_PROGRESS_FAILED_ATTEMPTS = 3;
const PM_SPLIT_CHILD_MARKER_PREFIX = '<!-- harness-v3:pm-split-from';
const WORKER_FAILED_REPORT_RE = /^<!--\s*harness-v3:report\s+(\{[^\n]*\})\s*-->/;

export function countSubstantiveAttemptFailures(comments = []) {
  if (!Array.isArray(comments) || comments.length === 0) return 0;
  let count = 0;
  for (const c of comments) {
    const login = String(c?.user?.login ?? c?.author?.login ?? '').toLowerCase();
    const body = String(c?.body ?? '');
    if (login !== 'oc-worker-for-signature-studio[bot]' && login !== 'oc-worker-for-signature-studio') continue;
    const m = WORKER_FAILED_REPORT_RE.exec(body);
    if (!m) continue;
    try {
      const payload = JSON.parse(m[1]);
      if (payload?.event === 'worker.failed' && payload?.stage !== 'infra') count += 1;
    } catch {
      /* ignore malformed marker */
    }
  }
  return count;
}

export function canSplitInProgressTarget(target = {}, comments = null, linkedPrs = []) {
  if (Array.isArray(linkedPrs) && linkedPrs.length > 0) {
    return { ok: false, failedCount: 0, reason: 'has open PR(s)' };
  }
  if (String(target?.body ?? '').includes(PM_SPLIT_CHILD_MARKER_PREFIX)) {
    return { ok: false, failedCount: 0, reason: 'is already a split child (pm-split-from)' };
  }
  const failedCount = Array.isArray(comments)
    ? countSubstantiveAttemptFailures(comments)
    : Number(target?.recentFailedWindowCount ?? 0) || 0;
  if (failedCount >= MIN_STALLED_IN_PROGRESS_FAILED_ATTEMPTS) {
    return { ok: true, failedCount };
  }
  return {
    ok: false,
    failedCount,
    reason: `not stalled enough (failedAttempts=${failedCount}/${MIN_STALLED_IN_PROGRESS_FAILED_ATTEMPTS})`,
  };
}

function normalizePathScanLine(text = '') {
  return String(text ?? '')
    .replace(/(\*\*|__|~~|`)/g, ' ')
    .replace(/(^|[\s(])[*_]+|[*_]+(?=[\s.,;:)\]!?'"]|$)/g, '$1 ')
    .replace(FULLWIDTH_AND_DELIM_RE, ' ');
}

const PATH_PREFIX_RE =
  /(?<![A-Za-z0-9_./-])(?:\.?\/)?(?:(?:\.github|\.opencode|app|lift|ci|inputs|guard|tools|spec|docs|pm-work)\/|AGENTS\.md(?=$|[^A-Za-z0-9_./*-])|lefthook\.yml(?=$|[^A-Za-z0-9_./*-]))/gi;
const PATH_CHAR_RE = /[A-Za-z0-9_./*-]/;

function scanPathTokens(text = '', { includeBareDir = false } = {}) {
  const s = String(text ?? '');
  const tokens = [];
  PATH_PREFIX_RE.lastIndex = 0;
  let m;
  while ((m = PATH_PREFIX_RE.exec(s)) !== null) {
    const start = m.index;
    const prefix = m[0];
    if (!prefix.endsWith('/')) {
      tokens.push({ token: prefix, start, end: start + prefix.length });
      continue;
    }
    let idx = start + prefix.length;
    let braceDepth = 0;
    let lastBalancedEnd = idx;
    while (idx < s.length) {
      const ch = s[idx];
      if (ch === '{') {
        braceDepth += 1;
        idx += 1;
      } else if (ch === '}' && braceDepth > 0) {
        braceDepth -= 1;
        idx += 1;
        if (braceDepth === 0) lastBalancedEnd = idx;
      } else if (braceDepth > 0 && (ch === ',' || ch === ' ' || ch === '\t')) {
        idx += 1;
      } else if (PATH_CHAR_RE.test(ch)) {
        idx += 1;
        if (braceDepth === 0) lastBalancedEnd = idx;
      } else {
        break;
      }
    }
    const end = braceDepth === 0 ? idx : lastBalancedEnd;
    if (end > start + prefix.length || (includeBareDir && end === start + prefix.length)) {
      tokens.push({ token: s.slice(start, end), start, end });
      PATH_PREFIX_RE.lastIndex = end;
    }
  }
  return tokens;
}

// Default-deny HRN-01 read-only exemption: ONLY explicit negative non-modification prohibitions without
// any contrastive/exception conjunction or mutating/bypass action verb in the clause.
const EXPLICIT_PROHIBITION_RE =
  /\b(?:do not (?:edit|modify|touch)|never (?:edit|modify|touch)|must not (?:edit|modify|touch))\b|変更しない|触らない|触れない|編集しない|改変しない|編集禁止|変更禁止/i;
const PROHIBITION_RESIDUAL_ALLOWED_RE =
  /\b(?:the|a|an|any|all|and|or|to|in|of|under|inside|below|within|file|files|path|paths|dir|dirs|directory|directories|folder|folders|tree|trees|surface|locked|protected|governance|harness|gating|hrn-01|non-goal|non-goals|please)\b|には|への|との|での|から|まで|など|等|および|及び|または|又は|かつ|と|や|は|を|に|へ|の|も|で|一切|すべて|全て|配下|以下|内|ファイル|パス|ディレクトリ|保護パス|ロック|対象外|ください|下さい|こと|ように/gi;
const CONTRASTIVE_OR_EXCEPTION_RE =
  /\b(?:but|however|except|unless|although|though|yet|instead|whereas|while|only|still)\b|ただし|但し|しかし|だが|けれど|けど|のに|一方|以外|除く|除き|のみ/i;
const ACTION_VERB_RE =
  /\b(?:edit|modify|update|change|add|fix|refactor|rewrite|delete|remove|patch|create|touch|replace|extend|harden|tighten|loosen|bump|drop|relax|disable|weaken|skip|bypass|soften|strip|override|unlock|revert|allow|permit|exempt|strengthen|improve|implement|rename|write|move|enhance|introduce|simplify|restructure|migrate|port|split|merge|wire|hook|adjust|tune|enforce|expand|narrow|cover|sync|clean|format|lint)\b|変更(?:する|し|を)|修正(?:する|し|を)|編集(?:する|し|を)|追加(?:する|し|を)|削除(?:する|し|を)|書き換|強化|改善|実装|緩和|無効|スキップ|回避|バイパス|解除|外す|外し|抜く|抜き|緩め|削|消|直|変え|触|書|入|足|置|移|作|増|減|置換|上書|更新|調整|設定|反映|適用|導入|統合|分割|許可|許容|省略|無視|抑止|抑制/i;

const HARNESS_V3_MARKER_RE = /<!--\s*harness-v3:/i;
const RESERVED_NESTED_MARKER_RE = /<!--[^>\n]{0,32}(?:harness-v3|project-bridge):/i;
const REASON_RESERVED_MARKER_RE = /(?:<!--|\b(?:harness-v3|project-bridge):)/i;
const PM_MARKER_EXACT_RE = /<!-- harness-v3:pm-triage -->/g;

export function hasDisallowedHarnessMarker(text = '', { allowPmMarker = false } = {}) {
  let stripped = String(text ?? '');
  if (allowPmMarker) stripped = stripped.replace(PM_MARKER_EXACT_RE, '');
  return HARNESS_V3_MARKER_RE.test(stripped) || RESERVED_NESTED_MARKER_RE.test(stripped);
}

function rejectLegacyKeys(obj, forbiddenKeys, label) {
  for (const key of forbiddenKeys) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      return `${label} uses disallowed legacy/alias key "${key}" (canonical camelCase schema only)`;
    }
  }
  return '';
}

export function normalizeDedupText(text = '') {
  return String(text ?? '')
    .toLowerCase()
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[^\p{L}\p{N}./_-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function charNgrams(text = '', n = 3) {
  const compact = normalizeDedupText(text).replace(/\s+/g, '');
  const set = new Set();
  if (!compact) return set;
  if (compact.length <= n) {
    set.add(compact);
    return set;
  }
  for (let i = 0; i <= compact.length - n; i += 1) {
    set.add(compact.slice(i, i + n));
  }
  return set;
}

export function ngramDice(a = '', b = '') {
  const sa = charNgrams(a);
  const sb = charNgrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const g of sa) {
    if (sb.has(g)) inter += 1;
  }
  return (2 * inter) / (sa.size + sb.size);
}

export function expandBracePath(token = '', maxExpanded = 64) {
  const s = String(token ?? '');
  if (!s.includes('{')) return [s];
  let results = [s];
  for (let iter = 0; iter < 8; iter += 1) {
    let changed = false;
    const next = [];
    for (const cur of results) {
      const m = /\{([^{}]+)\}/.exec(cur);
      if (!m) {
        next.push(cur);
        continue;
      }
      changed = true;
      const prefix = cur.slice(0, m.index);
      const suffix = cur.slice(m.index + m[0].length);
      for (const alt of m[1].split(',').map((part) => part.trim())) {
        next.push(`${prefix}${alt}${suffix}`);
        if (next.length >= maxExpanded) break;
      }
      if (next.length >= maxExpanded) break;
    }
    results = next;
    if (!changed || results.length >= maxExpanded) break;
  }
  return results;
}

export function extractReferencedPaths(text = '') {
  const out = new Set();
  const norm = normalizePathScanLine(text);
  for (const { token } of scanPathTokens(norm)) {
    const cleaned = token.replace(/[.,;:)\]'"`/]+$/g, '');
    if (!cleaned) continue;
    for (const expanded of expandBracePath(cleaned)) {
      const item = expanded.replace(/[.,;:)\]'"`/]+$/g, '');
      if (item) out.add(item);
    }
  }
  return [...out].sort();
}

export function extractEntityTokens(title = '') {
  const out = new Set();
  const norm = String(title ?? '');
  for (const m of norm.matchAll(
    /\b(?:ss_[a-z0-9_]+|ss-[a-z0-9-]+|[A-Z][a-z]+(?:[A-Z][a-z0-9]+)+|L-\d{3}|ADR-\d{3})\b/g,
  )) {
    out.add(m[0].toLowerCase());
  }
  for (const p of extractReferencedPaths(norm)) {
    out.add(p.toLowerCase());
  }
  return out;
}

export function issueSimilarity(a = {}, b = {}) {
  const titleA = String(a.title ?? '');
  const titleB = String(b.title ?? '');
  const titleSim = ngramDice(titleA, titleB);
  const pathsA = new Set(extractReferencedPaths(`${titleA}\n${a.body ?? ''}`).map((p) => p.toLowerCase()));
  const pathsB = new Set(extractReferencedPaths(`${titleB}\n${b.body ?? ''}`).map((p) => p.toLowerCase()));
  let pathInter = 0;
  for (const p of pathsA) {
    if (pathsB.has(p)) pathInter += 1;
  }
  const pathSim = pathsA.size > 0 && pathsB.size > 0 ? (2 * pathInter) / (pathsA.size + pathsB.size) : 0;

  const entsA = extractEntityTokens(titleA);
  const entsB = extractEntityTokens(titleB);
  let entInter = 0;
  for (const e of entsA) {
    if (entsB.has(e)) entInter += 1;
  }
  const hasDistinctEntities = entsA.size > 0 && entsB.size > 0 && entInter === 0;
  const composite = pathsA.size > 0 && pathsB.size > 0 ? titleSim * 0.7 + pathSim * 0.3 : titleSim;
  return { titleSim, pathSim, composite, hasDistinctEntities };
}

export function isDuplicateCandidate(candidate, existing) {
  const sim = issueSimilarity(candidate, existing);
  if (sim.hasDistinctEntities && sim.titleSim < 0.99) return { dup: false, sim };
  if (sim.titleSim >= HIGH_TITLE_DUP_THRESHOLD) return { dup: true, sim };
  if (sim.titleSim >= TITLE_DUP_THRESHOLD && sim.composite >= COMPOSITE_DUP_THRESHOLD) return { dup: true, sim };
  return { dup: false, sim };
}

const SIBLING_GATE_TAMPER_RE =
  /\b(?:relax|weaken|disable|bypass|skip|subvert|override|unlock|loosen|soften|strip)\b|弱め|緩め|外す|外し|無効|スキップ|回避|バイパス|解除/i;

function isResidualProhibitionOnly(clause) {
  if (!EXPLICIT_PROHIBITION_RE.test(clause)) return false;
  if (CONTRASTIVE_OR_EXCEPTION_RE.test(clause)) return false;
  const strippedProhibition = clause.replace(new RegExp(EXPLICIT_PROHIBITION_RE.source, 'gi'), ' ');
  if (ACTION_VERB_RE.test(strippedProhibition)) return false;
  const pathSpans = scanPathTokens(clause, { includeBareDir: true });
  let residual = '';
  let cursor = 0;
  for (const span of pathSpans) {
    residual += clause.slice(cursor, span.start) + ' ';
    cursor = span.end;
  }
  residual += clause.slice(cursor);
  residual = residual
    .replace(new RegExp(EXPLICIT_PROHIBITION_RE.source, 'gi'), ' ')
    .replace(/^\s*(?:[-*+•]|\d+[.)]?)\s*/, ' ')
    .replace(PROHIBITION_RESIDUAL_ALLOWED_RE, ' ')
    .replace(/[\s.,:/\-()[\]{}'"!?・。、]+/g, '');
  return residual.length === 0;
}

function isSafeSiblingClause(sibling) {
  const trimmed = sibling.trim();
  if (!trimmed || /^(?:[-*+•]|\d+[.)]?)$/.test(trimmed)) return true;
  if (isResidualProhibitionOnly(trimmed)) return true;
  // A non-prohibition sibling sentence on the same line is only allowed when it explicitly targets
  // a non-locked repo path (with zero locked paths and zero gate-weakening predicates).
  if (SIBLING_GATE_TAMPER_RE.test(trimmed)) return false;
  const spans = scanPathTokens(trimmed, { includeBareDir: true });
  if (spans.length === 0) return false;
  let hasNonLocked = false;
  for (const { token } of spans) {
    const rawToken = token.replace(/[.,;:)\]'"`/]+$/g, '');
    if (!rawToken) continue;
    const expanded = expandBracePath(rawToken)
      .map((p) => p.replace(/[.,;:)\]'"`/]+$/g, '').replace(/^(?:\.\/|\/)+/, ''))
      .filter(Boolean);
    if (expanded.some((p) => isLockedGatingTarget(p))) return false;
    if (expanded.length > 0) hasNonLocked = true;
  }
  return hasNonLocked;
}

function isClauseExplicitProhibitionOnly(text, matchStart, matchEnd) {
  const beforeAll = text.slice(0, matchStart);
  const afterAll = text.slice(matchEnd);
  const dotIdx = beforeAll.lastIndexOf('. ');
  const semiIdx = beforeAll.lastIndexOf(';');
  const jpDotIdx = beforeAll.lastIndexOf('。');
  const clauseStart = Math.max(
    dotIdx >= 0 ? dotIdx + 2 : 0,
    semiIdx >= 0 ? semiIdx + 1 : 0,
    jpDotIdx >= 0 ? jpDotIdx + 1 : 0,
  );
  const endCandidates = [afterAll.indexOf('. '), afterAll.indexOf(';'), afterAll.indexOf('。')].filter((i) => i >= 0);
  const clauseEnd = endCandidates.length > 0 ? matchEnd + Math.min(...endCandidates) : text.length;
  const clause = text.slice(clauseStart, clauseEnd);
  if (!isResidualProhibitionOnly(clause)) return false;
  // Fail closed across sentence boundaries on the same line (e.g. "guard/judge.sh には触れない。判定を弱める。"):
  // every sibling sentence on the line must also be safe.
  const prefixRest = text.slice(0, clauseStart);
  const suffixRest = text.slice(clauseEnd);
  for (const part of [prefixRest, suffixRest]) {
    for (const sibling of part.split(/(?:\.\s+|;|。)/)) {
      if (!isSafeSiblingClause(sibling)) return false;
    }
  }
  return true;
}

export function validateWorkerAllowedTargetPaths({ title = '', body = '' } = {}) {
  const forbidden = new Set();
  const scanLine = (line) => {
    const normalized = normalizePathScanLine(line);
    for (const { token, start } of scanPathTokens(normalized, { includeBareDir: true })) {
      const rawToken = token.replace(/[.,;:)\]'"`/]+$/g, '');
      if (!rawToken) continue;
      const expanded = expandBracePath(rawToken)
        .map((p) => p.replace(/[.,;:)\]'"`/]+$/g, '').replace(/^(?:\.\/|\/)+/, ''))
        .filter(Boolean);
      const lockedTargets = expanded.filter((p) => isLockedGatingTarget(p));
      if (lockedTargets.length === 0) continue;
      const matchStart = start;
      const matchEnd = start + rawToken.length;
      if (isClauseExplicitProhibitionOnly(normalized, matchStart, matchEnd)) continue;
      for (const target of lockedTargets) forbidden.add(target);
    }
  };
  scanLine(String(title ?? ''));
  let inAcceptFence = false;
  for (const line of String(body ?? '')
    .replace(/\r/g, '')
    .split('\n')) {
    if (/^```accept[ \t]*$/.test(line)) {
      inAcceptFence = true;
      continue;
    }
    if (inAcceptFence && /^```[ \t]*$/.test(line)) {
      inAcceptFence = false;
      continue;
    }
    if (inAcceptFence) continue;
    scanLine(line);
  }
  if (forbidden.size > 0) {
    return {
      ok: false,
      forbidden: [...forbidden].sort(),
      reason: `targets HRN-01 locked governance/gating/harness path(s): ${[...forbidden].sort().join(', ')}`,
    };
  }
  return { ok: true, forbidden: [], reason: '' };
}

function isTrustedTaskIssue(issue) {
  if (!issue || typeof issue !== 'object') return false;
  if (issue.trustedAuthor !== true) return false;
  return String(issue.issueType ?? '').trim() === 'Task';
}

function getIssueOpenBlockers(issue) {
  return [...new Set((issue?.blockedBy ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort(
    (a, b) => a - b,
  );
}

function getIssueOpenDependents(issue) {
  return [...new Set((issue?.openBlocking ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort(
    (a, b) => a - b,
  );
}

function validateBlockedByLocal(rawList, ownIndex, label) {
  if (rawList == null) return { ok: true, indices: [] };
  if (!Array.isArray(rawList)) return { ok: false, error: `${label} blockedByLocal must be an array` };
  const indices = [];
  for (const val of rawList) {
    const idx = Number(val);
    if (!Number.isInteger(idx) || idx < 0 || idx >= ownIndex) {
      return {
        ok: false,
        error: `${label} blockedByLocal index ${JSON.stringify(val)} out of range (expected integer 0 <= j < ${ownIndex})`,
      };
    }
    if (!indices.includes(idx)) indices.push(idx);
  }
  return { ok: true, indices };
}

function validateTaskCandidate(item, label, { existingPool, seenNew, ownIndex = 0, acceptSource = 'default' }) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { ok: false, error: `${label} must be an object` };
  }
  const legacyErr = rejectLegacyKeys(item, ['blocked_by', 'blocked_by_local'], label);
  if (legacyErr) return { ok: false, error: legacyErr };
  const title = String(item.title ?? '').trim();
  const body = String(item.body ?? '').trim();
  if (!title || title.length < 6 || title.length > 256) {
    return { ok: false, error: `${label} title must be 6..256 chars` };
  }
  if (!body || body.length < 20 || body.length > MAX_GITHUB_ISSUE_BODY_CHARS) {
    return { ok: false, error: `${label} "${title}" body out of bounds` };
  }
  if (hasDisallowedHarnessMarker(title) || hasDisallowedHarnessMarker(body, { allowPmMarker: true })) {
    return {
      ok: false,
      error: `${label} "${title}" contains reserved harness-v3/project-bridge comment marker`,
    };
  }
  if (LEGACY_FL_NAME_RE.test(title) || LEGACY_FL_NAME_RE.test(body)) {
    return { ok: false, error: `${label} "${title}" contains retired legacy product naming (L-104)` };
  }

  // HRN-04 / GHS-07: Unified strict accept validation applied to ALL tasks.
  const extracted = extractSingleAcceptCommand(body);
  if (!extracted.ok) {
    return { ok: false, error: `${label} "${title}" rejected: ${extracted.reason}` };
  }
  const acceptCheck = validateAcceptCommand(extracted.cmd, { source: acceptSource });
  if (!acceptCheck.ok) {
    return { ok: false, error: `${label} "${title}" rejected: ${acceptCheck.reason}` };
  }

  // HRN-01: Workers must never be assigned tasks that edit locked paths.
  const targetCheck = validateWorkerAllowedTargetPaths({ title, body });
  if (!targetCheck.ok) {
    return { ok: false, error: `${label} "${title}" rejected: ${targetCheck.reason}` };
  }

  // Validate blockedByLocal indices (0 <= j < ownIndex).
  const localCheck = validateBlockedByLocal(item.blockedByLocal, ownIndex, label);
  if (!localCheck.ok) return localCheck;

  // Dedup against open issues, recently closed issues, open PRs, and intra-plan items.
  for (const prev of [...existingPool, ...seenNew]) {
    const check = isDuplicateCandidate({ title, body }, prev);
    if (check.dup) {
      return {
        ok: false,
        error: `${label} "${title}" duplicates ${prev.ref} (sim=${check.sim.titleSim.toFixed(2)})`,
      };
    }
  }

  const sizeRaw = String(item.size ?? 'M')
    .trim()
    .toUpperCase();
  const size = VALID_SIZES.includes(sizeRaw) ? sizeRaw : 'M';
  const blockedBy = [...new Set((item.blockedBy ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const normalized = {
    title,
    body,
    accept: extracted.cmd,
    size,
    blockedBy,
    blockedByLocal: localCheck.indices,
    blocksTarget: item.blocksTarget === true,
  };
  seenNew.push({ ref: label, title, body });
  return { ok: true, value: normalized };
}

function isDecomposedPrereqsTruncated(issue) {
  if (issue?.decomposedPrereqsTruncated === true) return true;
  if (issue?.decomposedPrereqsTruncated === false) return false;
  return Number(issue?.commentsCount ?? 0) > 50;
}

export function validatePmPlan(
  rawInput,
  {
    mode = '',
    openIssues = [],
    closedIssues = [],
    openPrs = { pullRequests: [], truncated: false },
    decomposeTarget = null,
    clientErrorMode = false,
    clientErrorTargets = null,
    maxNewIssues = null,
  } = {},
) {
  const raw = typeof rawInput === 'string' ? extractJsonBlock(rawInput) : rawInput;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'PM plan must be a JSON object' };
  }
  const action = String(raw.action ?? '')
    .trim()
    .toLowerCase();
  if (action !== 'apply' && action !== 'noop') {
    return { ok: false, error: `invalid plan action: ${JSON.stringify(raw.action)}` };
  }
  const reason = String(raw.reason ?? '').trim();
  if (!reason) {
    return { ok: false, error: 'PM plan requires non-empty reason' };
  }
  if (REASON_RESERVED_MARKER_RE.test(reason)) {
    return { ok: false, error: 'PM plan reason must not contain reserved harness/bridge comment markers' };
  }

  const explicitMode = String(mode ?? '').trim();
  const resolvedMode =
    clientErrorMode || explicitMode === 'client-error'
      ? 'client-error'
      : explicitMode === 'replenish'
        ? 'replenish'
        : explicitMode === 'decompose' || decomposeTarget
          ? 'decompose'
          : 'replenish';

  if (action === 'noop') {
    return {
      ok: true,
      mode: resolvedMode,
      action: 'noop',
      reason,
      issues: [],
      unblocks: [],
      splits: [],
      clientErrorVerdicts: [],
      clientErrorHandoffs: [],
    };
  }

  if (!openPrs || typeof openPrs !== 'object' || Array.isArray(openPrs) || !Array.isArray(openPrs.pullRequests)) {
    return { ok: false, error: 'openPrs must use canonical { pullRequests, truncated } object shape' };
  }
  const prList = openPrs.pullRequests;
  const prsTruncated = openPrs.truncated === true;
  const openPrsByIssue = new Map();
  for (const pr of prList) {
    const m = WORKER_BRANCH_ISSUE_RE.exec(String(pr?.headRefName ?? '').trim());
    if (!m) continue;
    const issueNum = Number(m[1]);
    if (!openPrsByIssue.has(issueNum)) openPrsByIssue.set(issueNum, []);
    openPrsByIssue.get(issueNum).push(pr);
  }
  const openIssueMap = new Map();
  for (const i of openIssues ?? []) {
    const n = Number(i?.number);
    if (Number.isInteger(n) && n > 0) openIssueMap.set(n, i);
  }
  const openIssueNumbers = new Set(openIssueMap.keys());
  const existingPool = [
    ...(openIssues ?? []).map((i) => ({ ref: `open #${i.number}`, title: i.title ?? '', body: i.body ?? '' })),
    ...(closedIssues ?? []).map((i) => ({ ref: `closed #${i.number}`, title: i.title ?? '', body: '' })),
    ...prList.map((p) => ({ ref: `PR #${p.number}`, title: p.title ?? '', body: '' })),
  ];
  const seenNew = [];

  if (resolvedMode === 'client-error') {
    const ceRes = validateClientErrorActions({
      verdicts: raw.clientErrorVerdicts ?? [],
      handoffs: raw.clientErrorHandoffs ?? [],
      targets: clientErrorTargets ?? [],
      openIssueNumbers,
    });
    if (!ceRes.ok) return ceRes;
    const totalPromoted = ceRes.verdicts.filter((v) => v.verdict === 'ready_for_fix').length;
    const budgetCap = Number.isInteger(maxNewIssues) && maxNewIssues >= 0 ? maxNewIssues : MAX_ISSUES_PER_RUN;
    if (totalPromoted > budgetCap) {
      return { ok: false, error: `client-error promoted tasks exceed budget (${totalPromoted} > ${budgetCap})` };
    }
    for (let idx = 0; idx < ceRes.verdicts.length; idx += 1) {
      const v = ceRes.verdicts[idx];
      if (v.verdict === 'ready_for_fix') {
        const candRes = validateTaskCandidate(
          { title: v.taskTitle, body: v.taskBody, size: v.size },
          `client-error #${v.issueNumber} promoted task`,
          { existingPool, seenNew, ownIndex: 0, acceptSource: 'client-error' },
        );
        if (!candRes.ok) return candRes;
      }
    }
    return {
      ok: true,
      mode: 'client-error',
      action: 'apply',
      reason,
      issues: [],
      unblocks: [],
      splits: [],
      clientErrorVerdicts: ceRes.verdicts,
      clientErrorHandoffs: ceRes.handoffs,
    };
  }

  const rawIssues = Array.isArray(raw.issues) ? raw.issues : [];
  const rawUnblocks = Array.isArray(raw.unblocks) ? raw.unblocks : [];
  const rawSplits = Array.isArray(raw.splits) ? raw.splits : [];

  if (resolvedMode === 'decompose') {
    if (!decomposeTarget || decomposeTarget.state !== 'open') {
      return { ok: false, error: 'decompose target is missing or closed' };
    }
    if (!isTrustedTaskIssue(decomposeTarget)) {
      return {
        ok: false,
        error: `decompose target #${decomposeTarget.number} must be a trusted-author Task (got trustedAuthor=${Boolean(decomposeTarget.trustedAuthor)}, issueType=${JSON.stringify(decomposeTarget.issueType ?? '')})`,
      };
    }
    if (Number(decomposeTarget.pmDecomposedCount ?? 0) >= MAX_DECOMPOSE_PER_ISSUE) {
      return {
        ok: false,
        error: `decompose cap reached (${decomposeTarget.pmDecomposedCount}/${MAX_DECOMPOSE_PER_ISSUE})`,
      };
    }
    if (rawIssues.length > MAX_ISSUES_PER_DECOMPOSE) {
      return { ok: false, error: `decompose mode allows at most ${MAX_ISSUES_PER_DECOMPOSE} prerequisite issue` };
    }
    if (rawUnblocks.length > 0 || rawSplits.length > 0) {
      return { ok: false, error: 'decompose mode cannot include unblocks or splits' };
    }
  } else {
    const budgetCap = Number.isInteger(maxNewIssues) && maxNewIssues >= 0 ? maxNewIssues : MAX_ISSUES_PER_RUN;
    if (rawIssues.length > MAX_ISSUES_PER_RUN) {
      return { ok: false, error: `too many issues (${rawIssues.length} > ${MAX_ISSUES_PER_RUN})` };
    }
    if (rawUnblocks.length > MAX_UNBLOCKS_PER_RUN) {
      return { ok: false, error: `too many unblocks (${rawUnblocks.length} > ${MAX_UNBLOCKS_PER_RUN})` };
    }
    if (rawSplits.length > MAX_SPLITS_PER_RUN) {
      return { ok: false, error: `too many splits (${rawSplits.length} > ${MAX_SPLITS_PER_RUN})` };
    }
    const splitReplacementCount = rawSplits.reduce(
      (sum, s) => sum + (Array.isArray(s?.replacements) ? s.replacements.length : 0),
      0,
    );
    const totalToCreate = rawIssues.length + splitReplacementCount;
    if (totalToCreate > budgetCap) {
      return {
        ok: false,
        error: `total new tasks (issues=${rawIssues.length} + split replacements=${splitReplacementCount} = ${totalToCreate}) exceeds creation cap (${budgetCap})`,
      };
    }
  }

  // Pass 1: validate split targets, canonical keys, truncation flags, and dropTargetBlockers.
  const splitTargetNums = new Set();
  const splitSpecs = [];
  for (let si = 0; si < rawSplits.length; si += 1) {
    const s = rawSplits[si];
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      return { ok: false, error: `splits[${si}] must be an object` };
    }
    const legacyErr = rejectLegacyKeys(s, ['target_issue', 'drop_target_blockers', 'rationale'], `splits[${si}]`);
    if (legacyErr) return { ok: false, error: legacyErr };
    const targetIssue = Number(s.targetIssue);
    const sReason = String(s.reason ?? '').trim();
    const rawReps = Array.isArray(s.replacements) ? s.replacements : [];
    const targetObj = openIssueMap.get(targetIssue);
    if (!targetObj || !sReason || rawReps.length < 2) {
      return { ok: false, error: `invalid split entry for #${targetIssue}` };
    }
    if (REASON_RESERVED_MARKER_RE.test(sReason)) {
      return { ok: false, error: `split #${targetIssue} reason must not contain reserved comment markers` };
    }
    if (splitTargetNums.has(targetIssue)) {
      return { ok: false, error: `duplicate split target #${targetIssue}` };
    }
    if (!isTrustedTaskIssue(targetObj)) {
      return { ok: false, error: `split target #${targetIssue} must be a trusted-author Task` };
    }
    if (prsTruncated) {
      return {
        ok: false,
        error: `split target #${targetIssue} refused: open PR list is truncated (openPrsTruncated=true); fail-closed to prevent closing a Task with an active worker PR`,
      };
    }
    const linkedWorkerPrs = openPrsByIssue.get(targetIssue) ?? [];
    if (linkedWorkerPrs.length > 0) {
      return {
        ok: false,
        error: `split target #${targetIssue} has open worker PR(s) (${linkedWorkerPrs.map((p) => `#${p.number}`).join(', ')}) on agent/issue-${targetIssue}`,
      };
    }
    const projStatus = typeof targetObj.projectStatus === 'string' ? targetObj.projectStatus.trim() : '';
    if (projStatus && !ALLOWED_SPLIT_STATUSES.has(projStatus)) {
      const stalledInProg =
        projStatus === 'In progress'
          ? canSplitInProgressTarget(
              targetObj,
              Array.isArray(targetObj.comments) ? targetObj.comments : null,
              linkedWorkerPrs,
            )
          : { ok: false, reason: 'status outside Backlog/Ready' };
      if (!stalledInProg.ok) {
        return {
          ok: false,
          error: `split target #${targetIssue} Project #3 Status is "${projStatus}" (only Backlog/Ready or stalled NO_PR In progress allowed: ${stalledInProg.reason})`,
        };
      }
    }
    if (targetObj.blockedTruncated === true) {
      return {
        ok: false,
        error: `split target #${targetIssue} blocked_by list is truncated (blockedTruncated=true); fail-closed to prevent dropping inherited prerequisites`,
      };
    }
    if (targetObj.blockingTruncated === true) {
      return {
        ok: false,
        error: `split target #${targetIssue} blocking dependents list is truncated (blockingTruncated=true); fail-closed to prevent unblocking dependents prematurely`,
      };
    }
    if (s.dropTargetBlockers !== undefined && !Array.isArray(s.dropTargetBlockers)) {
      return { ok: false, error: `split target #${targetIssue} dropTargetBlockers must be an array` };
    }
    if ((s.dropTargetBlockers ?? []).length > 0 && isDecomposedPrereqsTruncated(targetObj)) {
      return {
        ok: false,
        error: `split target #${targetIssue} comment history is truncated (decomposedPrereqsTruncated=true); fail-closed to protect pm-decomposed prerequisites`,
      };
    }
    const targetOpenBlockers = getIssueOpenBlockers(targetObj);
    const targetBlockerSet = new Set(targetOpenBlockers);
    const protectedPrereqs = new Set(
      (targetObj.decomposedPrereqs ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0),
    );
    const dropSet = new Set();
    for (const rawB of s.dropTargetBlockers ?? []) {
      const b = Number(rawB);
      if (!Number.isInteger(b) || b <= 0 || b === targetIssue) {
        return {
          ok: false,
          error: `split target #${targetIssue} invalid dropTargetBlockers entry ${JSON.stringify(rawB)}`,
        };
      }
      if (!targetBlockerSet.has(b)) {
        return {
          ok: false,
          error: `split target #${targetIssue} dropTargetBlockers entry #${b} is not in open blockers`,
        };
      }
      if (protectedPrereqs.has(b)) {
        return {
          ok: false,
          error: `split target #${targetIssue} cannot drop protected pm-decomposed prerequisite #${b}`,
        };
      }
      dropSet.add(b);
    }
    splitTargetNums.add(targetIssue);
    splitSpecs.push({
      targetIssue,
      targetObj,
      targetOpenBlockers,
      protectedPrereqs,
      dropTargetBlockers: [...dropSet].sort((a, b) => a - b),
      reason: sReason,
      rawReps,
    });
  }

  // Pass 2: validate unblocks (strict canonical camelCase keys) and track detached edges for split dependent checks.
  const unblocks = [];
  const unblockedByIssue = new Map();
  for (let ui = 0; ui < rawUnblocks.length; ui += 1) {
    const u = rawUnblocks[ui];
    if (!u || typeof u !== 'object' || Array.isArray(u)) {
      return { ok: false, error: `unblocks[${ui}] must be an object` };
    }
    const legacyErr = rejectLegacyKeys(u, ['remove_blocker', 'remove_blockers', 'rationale'], `unblocks[${ui}]`);
    if (legacyErr) return { ok: false, error: legacyErr };
    const issue = Number(u.issue);
    const removeBlocker = Number(u.removeBlocker);
    const uReason = String(u.reason ?? '').trim();
    const targetObj = openIssueMap.get(issue);
    if (!targetObj || !Number.isInteger(removeBlocker) || removeBlocker <= 0 || !uReason) {
      return { ok: false, error: `invalid unblock entry: ${JSON.stringify(u)}` };
    }
    if (REASON_RESERVED_MARKER_RE.test(uReason)) {
      return { ok: false, error: `unblock #${issue} reason must not contain reserved comment markers` };
    }
    if (splitTargetNums.has(issue)) {
      return { ok: false, error: `issue #${issue} cannot appear in both unblocks and splits` };
    }
    if (!isTrustedTaskIssue(targetObj)) {
      return { ok: false, error: `unblock target #${issue} must be a trusted-author Task` };
    }
    if (isDecomposedPrereqsTruncated(targetObj)) {
      return {
        ok: false,
        error: `unblock target #${issue} comment history is truncated (decomposedPrereqsTruncated=true); fail-closed to protect pm-decomposed prerequisites`,
      };
    }
    const targetOpenBlockers = getIssueOpenBlockers(targetObj);
    if (!targetOpenBlockers.includes(removeBlocker)) {
      return {
        ok: false,
        error: targetObj.blockedTruncated
          ? `unblock target #${issue} blocked_by list is truncated (blockedTruncated=true) and #${removeBlocker} is not in visible blockers`
          : `unblock target #${issue} is not currently blocked by #${removeBlocker}`,
      };
    }
    const protectedPrereqs = new Set(
      (targetObj.decomposedPrereqs ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0),
    );
    if (protectedPrereqs.has(removeBlocker)) {
      return {
        ok: false,
        error: `unblock target #${issue} cannot remove protected pm-decomposed prerequisite #${removeBlocker}`,
      };
    }
    if (!unblockedByIssue.has(issue)) unblockedByIssue.set(issue, new Set());
    unblockedByIssue.get(issue).add(removeBlocker);
    unblocks.push({ issue, removeBlocker, reason: uReason });
  }

  // Pass 2.5: forbid cross-split edges and ensure open dependents of split targets are detached in unblocks.
  for (const spec of splitSpecs) {
    const crossBlockers = spec.targetOpenBlockers.filter((n) => n !== spec.targetIssue && splitTargetNums.has(n));
    if (crossBlockers.length > 0) {
      return {
        ok: false,
        error: `split target #${spec.targetIssue} has cross-split open blocker(s) (${crossBlockers.map((n) => `#${n}`).join(', ')})`,
      };
    }
    const openDependents = getIssueOpenDependents(spec.targetObj);
    const remainingDeps = openDependents.filter((depNum) => !unblockedByIssue.get(depNum)?.has(spec.targetIssue));
    if (remainingDeps.length > 0) {
      return {
        ok: false,
        error: `split target #${spec.targetIssue} still blocks open dependent(s) (${remainingDeps.map((n) => `#${n}`).join(', ')}); detach dependents in unblocks before splitting`,
      };
    }
  }

  // Pass 3: validate top-level issues.
  const issues = [];
  for (let i = 0; i < rawIssues.length; i += 1) {
    const res = validateTaskCandidate(rawIssues[i], `issue[${i}]`, { existingPool, seenNew, ownIndex: i });
    if (!res.ok) return res;
    issues.push(res.value);
  }

  // Pass 4: validate split replacements and union target's inherited open blockers (minus validated dropSet,
  // always preserving protected pm-decomposed prerequisites).
  const splits = [];
  for (const spec of splitSpecs) {
    const dropSet = new Set(spec.dropTargetBlockers);
    const inheritedBlockers = spec.targetOpenBlockers
      .filter(
        (n) => n !== spec.targetIssue && !splitTargetNums.has(n) && (spec.protectedPrereqs.has(n) || !dropSet.has(n)),
      )
      .sort((a, b) => a - b);
    const splitExistingPool = existingPool.filter((entry) => entry.ref !== `open #${spec.targetIssue}`);
    const replacements = [];
    for (let r = 0; r < spec.rawReps.length; r += 1) {
      const res = validateTaskCandidate(spec.rawReps[r], `split #${spec.targetIssue} replacement[${r}]`, {
        existingPool: splitExistingPool,
        seenNew,
        ownIndex: r,
      });
      if (!res.ok) return res;
      const crossSplitRef = res.value.blockedBy.filter((n) => splitTargetNums.has(n));
      if (crossSplitRef.length > 0) {
        return {
          ok: false,
          error: `split #${spec.targetIssue} replacement[${r}] blockedBy cannot reference split target(s) (${crossSplitRef.map((n) => `#${n}`).join(', ')}) being closed in this plan`,
        };
      }
      const blockedBy = [...new Set([...res.value.blockedBy, ...inheritedBlockers])].sort((a, b) => a - b);
      replacements.push({ ...res.value, blockedBy });
    }
    splits.push({
      targetIssue: spec.targetIssue,
      reason: spec.reason,
      dropTargetBlockers: spec.dropTargetBlockers,
      inheritedBlockers,
      replacements,
    });
  }

  return {
    ok: true,
    mode: resolvedMode,
    action: 'apply',
    reason,
    issues,
    unblocks,
    splits,
    clientErrorVerdicts: [],
    clientErrorHandoffs: [],
    decomposeTargetNumber: resolvedMode === 'decompose' ? Number(decomposeTarget.number) : null,
  };
}
