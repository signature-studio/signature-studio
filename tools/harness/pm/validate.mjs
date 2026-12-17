// tools/harness/pm/validate.mjs
// Harness V3 PM plan validator:
// - Unified HRN-04 / GHS-07 strict accept enforcement on ALL filed/split/promoted tasks
// - HRN-01 locked target path rejection (posix-normalized paths, clause-bound read-only check, edit-verb deny)
// - Trusted author + Task issueType enforcement for unblocks, splits, and decompose targets
// - Split prerequisite inheritance, protected pm-decomposed prereq preservation, and fail-closed truncation checks
// - Total creation budget cap across issues + splits[*].replacements (GHS-12)
// - blocked_by_local index validation for same-plan prerequisite edges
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

// Matches repo paths even when prefixed with ./, /, or --flag= (normalized downstream by isLockedGatingTarget).
const PATH_TOKEN_RE =
  /(?:^|[\s(`'"[（【:：,=])((?:\.?\/)?(?:\.github|\.opencode|app|lift|ci|inputs|guard|tools|spec|docs|pm-work)\/[A-Za-z0-9_./*{},-]+|(?:\.?\/)?AGENTS\.md|(?:\.?\/)?lefthook\.yml)(?=$|[^\w./-])/gi;
const READONLY_LOCAL_RE =
  /\b(?:read-?only|do not (?:edit|modify|touch)|never (?:edit|modify|touch)|reference only)\b|変更しない|触らない|編集禁止/i;
const EDIT_VERB_RE =
  /\b(?:edit|modify|update|change|add|fix|refactor|rewrite|delete|remove|patch|create|touch|replace|extend|harden|tighten|loosen|bump|drop|relax|disable|weaken|skip|bypass|soften|strip|override|unlock|revert|allow|permit|exempt)\b|変更(?:する|し|を)|修正(?:する|し|を)|編集(?:する|し|を)|追加(?:する|し|を)|削除(?:する|し|を)|書き換|緩和|無効化|スキップ|回避|解除/i;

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

export function extractReferencedPaths(text = '') {
  const out = new Set();
  for (const m of String(text ?? '').matchAll(PATH_TOKEN_RE)) {
    const cleaned = m[1].replace(/[.,;:)\]'"`/]+$/g, '');
    if (cleaned) out.add(cleaned);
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

function isClauseReadOnlyForMatch(text, matchStart, matchEnd) {
  const beforeAll = text.slice(0, matchStart);
  const afterAll = text.slice(matchEnd);
  const clauseStart = Math.max(
    beforeAll.lastIndexOf('. ') + 2,
    beforeAll.lastIndexOf(';') + 1,
    beforeAll.lastIndexOf('。') + 1,
    0,
  );
  const endCandidates = [afterAll.indexOf('. '), afterAll.indexOf(';'), afterAll.indexOf('。')].filter((i) => i >= 0);
  const clauseEnd = endCandidates.length > 0 ? matchEnd + Math.min(...endCandidates) : text.length;
  const clause = text.slice(clauseStart, clauseEnd);
  if (EDIT_VERB_RE.test(clause)) return false;
  const winStart = Math.max(clauseStart, matchStart - 32);
  const winEnd = Math.min(clauseEnd, matchEnd + 32);
  return READONLY_LOCAL_RE.test(text.slice(winStart, winEnd));
}

export function validateWorkerAllowedTargetPaths({ title = '', body = '' } = {}) {
  const forbidden = new Set();
  const scanLine = (line) => {
    const text = String(line ?? '');
    for (const m of text.matchAll(PATH_TOKEN_RE)) {
      const cleaned = m[1].replace(/[.,;:)\]'"`/]+$/g, '');
      if (!cleaned || !isLockedGatingTarget(cleaned)) continue;
      const matchStart = (m.index ?? 0) + (m[0].length - m[1].length);
      const matchEnd = matchStart + cleaned.length;
      if (isClauseReadOnlyForMatch(text, matchStart, matchEnd)) continue;
      forbidden.add(cleaned);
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
  return [
    ...new Set(
      [...(issue?.blockedBy ?? []), ...(issue?.openBlockers ?? [])]
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0),
    ),
  ].sort((a, b) => a - b);
}

function getIssueOpenDependents(issue) {
  return [
    ...new Set(
      [...(issue?.openBlocking ?? []), ...(issue?.blocking ?? [])]
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0),
    ),
  ].sort((a, b) => a - b);
}

function validateBlockedByLocal(rawList, ownIndex, label) {
  if (rawList == null) return { ok: true, indices: [] };
  if (!Array.isArray(rawList)) return { ok: false, error: `${label} blocked_by_local must be an array` };
  const indices = [];
  for (const val of rawList) {
    const idx = Number(val);
    if (!Number.isInteger(idx) || idx < 0 || idx >= ownIndex) {
      return {
        ok: false,
        error: `${label} blocked_by_local index ${JSON.stringify(val)} out of range (expected integer 0 <= j < ${ownIndex})`,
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
  const title = String(item.title ?? '').trim();
  const body = String(item.body ?? '').trim();
  if (!title || title.length < 6 || title.length > 256) {
    return { ok: false, error: `${label} title must be 6..256 chars` };
  }
  if (!body || body.length < 20 || body.length > MAX_GITHUB_ISSUE_BODY_CHARS) {
    return { ok: false, error: `${label} "${title}" body out of bounds` };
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

  // Validate blocked_by_local indices (0 <= j < ownIndex).
  const localCheck = validateBlockedByLocal(item.blockedByLocal ?? item.blocked_by_local, ownIndex, label);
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
  const blockedBy = [
    ...new Set((item.blockedBy ?? item.blocked_by ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0)),
  ];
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

export function validatePmPlan(
  rawInput,
  {
    mode = 'replenish',
    openIssues = [],
    closedIssues = [],
    openPrs = [],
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

  const resolvedMode =
    clientErrorMode || mode === 'client-error'
      ? 'client-error'
      : decomposeTarget || mode === 'decompose'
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

  const openIssueMap = new Map();
  for (const i of openIssues ?? []) {
    const n = Number(i?.number);
    if (Number.isInteger(n) && n > 0) openIssueMap.set(n, i);
  }
  const openIssueNumbers = new Set(openIssueMap.keys());
  const existingPool = [
    ...(openIssues ?? []).map((i) => ({ ref: `open #${i.number}`, title: i.title ?? '', body: i.body ?? '' })),
    ...(closedIssues ?? []).map((i) => ({ ref: `closed #${i.number}`, title: i.title ?? '', body: '' })),
    ...(openPrs ?? []).map((p) => ({ ref: `PR #${p.number}`, title: p.title ?? '', body: '' })),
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
          { title: v.taskTitle, body: v.taskBody },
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

  // Pass 1: validate split targets, truncation flags, and drop_target_blockers.
  const splitTargetNums = new Set();
  const splitSpecs = [];
  for (const s of rawSplits) {
    const targetIssue = Number(s?.targetIssue ?? s?.target_issue);
    const sReason = String(s?.reason ?? s?.rationale ?? '').trim();
    const rawReps = Array.isArray(s?.replacements) ? s.replacements : [];
    const targetObj = openIssueMap.get(targetIssue);
    if (!targetObj || !sReason || rawReps.length < 2) {
      return { ok: false, error: `invalid split entry for #${targetIssue}` };
    }
    if (splitTargetNums.has(targetIssue)) {
      return { ok: false, error: `duplicate split target #${targetIssue}` };
    }
    if (!isTrustedTaskIssue(targetObj)) {
      return { ok: false, error: `split target #${targetIssue} must be a trusted-author Task` };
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
    const rawDrops = s?.dropTargetBlockers ?? s?.drop_target_blockers;
    if (rawDrops !== undefined && !Array.isArray(rawDrops)) {
      return { ok: false, error: `split target #${targetIssue} dropTargetBlockers must be an array` };
    }
    const targetOpenBlockers = getIssueOpenBlockers(targetObj);
    const targetBlockerSet = new Set(targetOpenBlockers);
    const protectedPrereqs = new Set(
      (targetObj.decomposedPrereqs ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0),
    );
    const dropSet = new Set();
    for (const rawB of rawDrops ?? []) {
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

  // Pass 2: validate unblocks and track detached edges for split dependent checks.
  const unblocks = [];
  const unblockedByIssue = new Map();
  for (const u of rawUnblocks) {
    const issue = Number(u?.issue);
    const removeBlocker = Number(u?.removeBlocker ?? u?.remove_blocker);
    const uReason = String(u?.reason ?? u?.rationale ?? '').trim();
    const targetObj = openIssueMap.get(issue);
    if (!targetObj || !Number.isInteger(removeBlocker) || removeBlocker <= 0 || !uReason) {
      return { ok: false, error: `invalid unblock entry: ${JSON.stringify(u)}` };
    }
    if (splitTargetNums.has(issue)) {
      return { ok: false, error: `issue #${issue} cannot appear in both unblocks and splits` };
    }
    if (!isTrustedTaskIssue(targetObj)) {
      return { ok: false, error: `unblock target #${issue} must be a trusted-author Task` };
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
