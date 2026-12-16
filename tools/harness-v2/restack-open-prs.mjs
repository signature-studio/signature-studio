#!/usr/bin/env node
// tools/harness-v2/restack-open-prs.mjs [BEFORE_SHA] [AFTER_SHA]
// Invoked on push: main (via oc-worker App token) to:
// 1) retarget and update-branch ONLY true stacked child agent/issue-* PRs whose parent branch just merged into main, and
// 2) sweep open same-repo agent/issue-* PRs and allowlisted dependabot/* Bot PRs targeting main via auto-merge-gate.mjs
//    to enqueue merge-ready PRs with bidirectional Dependabot/non-Dependabot Merge Queue isolation (both restack-open-prs.mjs
//    and per-PR auto-merge-gate.mjs account for both queued mergeQueue.entries and armed autoMergeRequest PRs, serializing
//    at most 1 dependabot/* PR only when main's MQ and armed PR set are empty AND deferring non-Dependabot PRs while a
//    Dependabot PR is queued or armed — intentionally prioritizing worker throughput under active traffic per L-128 so
//    Dependabot PRs drain during inter-wave quiet intervals without mixed-batch verify-merge-group rejections or adjacent
//    lockfile collisions; any narrow concurrent check-then-act window remains guarded fail-closed by verify-merge-group.mjs).
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HOLD_MERGE_LABEL,
  closeOrphanPrIfIssueClosed,
  disarmStaleAutoMerge,
  evaluateLivePrAutoMerge,
  extractWorkerIssueNumber,
  fetchEnforcedBranchChecks,
  fetchPrMergeQueueState,
  isConflictingPr,
  isGraphqlDependabotPr,
  isUnknownMergeability,
  notifyMergeConflict,
  reconcileStaleArmedPrs,
  shouldDisarmArmedPr,
  summarizeBaseMergeQueue,
} from './auto-merge-gate.mjs';
import { WORKER_BOT_LOGIN } from './constants.mjs';

const ZERO_SHA = '0000000000000000000000000000000000000000';
const SHA_RE = /^[0-9a-f]{40}$/i;
const RETARGET_CLOCK_SKEW_MS = 60 * 1000;
const RETARGET_WINDOW_MS = 30 * 60 * 1000;
const DEFAULT_MERGEABLE_POLL_DELAYS_MS = [5000, 5000, 5000];
export const DEFAULT_MAX_TOTAL_POLL_MS = 90_000;

function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.floor(ms));
}

const OPEN_PRS_QUERY = `query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    mergeQueue(branch: "main") {
      entries(first: 50) {
        totalCount
        nodes {
          pullRequest {
            number
            baseRefName
            headRefName
            author { __typename login }
            headRepository { nameWithOwner }
            baseRepository { nameWithOwner }
          }
        }
      }
    }
    pullRequests(states: OPEN, first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        isDraft
        baseRefName
        headRefName
        headRefOid
        mergeable
        mergeStateStatus
        author { __typename login }
        headRepository { nameWithOwner }
        baseRepository { nameWithOwner }
        mergeQueueEntry { id }
        autoMergeRequest { enabledAt }
        timelineItems(last: 10, itemTypes: [AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT, BASE_REF_CHANGED_EVENT]) {
          nodes {
            __typename
            ... on AutomaticBaseChangeSucceededEvent { oldBase newBase createdAt }
            ... on BaseRefChangedEvent { previousRefName currentRefName createdAt }
          }
        }
      }
    }
  }
}`;

export function extractMergedParentBranches(
  closedPrs = [],
  pushedShas = new Set(),
  { openBaseRefs = null, openHeadRefs = null } = {},
) {
  const baseRefs = openBaseRefs instanceof Set ? openBaseRefs : openBaseRefs ? new Set(openBaseRefs) : null;
  const headRefs = openHeadRefs instanceof Set ? openHeadRefs : openHeadRefs ? new Set(openHeadRefs) : null;
  const parents = new Map();
  for (const pr of closedPrs) {
    if (!pr?.merged_at) continue;
    if (String(pr.base?.ref ?? '') !== 'main') continue;
    const headRef = String(pr.head?.ref ?? '');
    if (!headRef || headRef === 'main') continue;
    const mergeSha = String(pr.merge_commit_sha ?? '');
    const matchedPush = Boolean(mergeSha && pushedShas.has(mergeSha));
    const matchedOpenBase = Boolean(baseRefs && baseRefs.has(headRef) && !(headRefs && headRefs.has(headRef)));
    if (!matchedPush && !matchedOpenBase) continue;
    const mergedAtMs = Date.parse(String(pr.merged_at));
    if (!Number.isFinite(mergedAtMs)) continue;
    const prev = parents.get(headRef);
    if (!prev || mergedAtMs >= prev.mergedAtMs) {
      parents.set(headRef, { number: Number(pr.number), mergedAtMs });
    }
  }
  return parents;
}

export function selectRestackTargets({ repo = '', mergedParents = new Map(), openPrs = [] } = {}) {
  if (!(mergedParents instanceof Map) || mergedParents.size === 0) return [];
  const targets = [];
  for (const pr of openPrs) {
    if (!pr || pr.isDraft) continue;
    if (pr.mergeQueueEntry != null) continue;
    const headRef = String(pr.headRefName ?? '');
    if (!headRef.startsWith('agent/issue-')) continue;
    const headRepo = String(pr.headRepository?.nameWithOwner ?? '');
    const baseRepo = String(pr.baseRepository?.nameWithOwner ?? '');
    if (!headRepo || headRepo !== baseRepo || (repo && headRepo !== repo)) continue;
    const headSha = String(pr.headRefOid ?? '');
    if (!SHA_RE.test(headSha)) continue;

    const baseRef = String(pr.baseRefName ?? '');
    if (baseRef !== 'main' && mergedParents.has(baseRef)) {
      const parent = mergedParents.get(baseRef);
      targets.push({
        number: Number(pr.number),
        headRef,
        headSha,
        parentBranch: baseRef,
        parentNumber: parent.number,
        needsRetarget: true,
        reason: `still targeting merged parent branch ${baseRef}`,
      });
      continue;
    }

    if (baseRef !== 'main') continue;
    const events = pr.timelineItems?.nodes ?? [];
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (!ev) continue;
      const type = String(ev.__typename ?? '');
      let oldBase = '';
      let newBase = '';
      if (type === 'AutomaticBaseChangeSucceededEvent') {
        oldBase = String(ev.oldBase ?? '');
        newBase = String(ev.newBase ?? '');
      } else if (type === 'BaseRefChangedEvent') {
        oldBase = String(ev.previousRefName ?? '');
        newBase = String(ev.currentRefName ?? '');
      } else {
        continue;
      }
      if (newBase !== 'main' || !oldBase || !mergedParents.has(oldBase)) continue;
      const parent = mergedParents.get(oldBase);
      const evMs = Date.parse(String(ev.createdAt ?? ''));
      if (!Number.isFinite(evMs)) continue;
      if (evMs < parent.mergedAtMs - RETARGET_CLOCK_SKEW_MS || evMs > parent.mergedAtMs + RETARGET_WINDOW_MS) {
        continue;
      }
      targets.push({
        number: Number(pr.number),
        headRef,
        headSha,
        parentBranch: oldBase,
        parentNumber: parent.number,
        needsRetarget: false,
        reason: `retargeted from merged parent ${oldBase} via ${type}`,
      });
      break;
    }
  }
  return targets;
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function ghApiJson(path) {
  return JSON.parse(gh(['api', path]));
}

function fetchPushedShas(repo, beforeSha, afterSha) {
  const shas = new Set();
  if (SHA_RE.test(afterSha)) shas.add(afterSha);
  if (SHA_RE.test(beforeSha) && beforeSha !== ZERO_SHA && SHA_RE.test(afterSha) && beforeSha !== afterSha) {
    const cmp = ghApiJson(`repos/${repo}/compare/${beforeSha}...${afterSha}`);
    const commits = Array.isArray(cmp?.commits) ? cmp.commits : [];
    if (Number.isInteger(cmp?.total_commits) && cmp.total_commits > commits.length) {
      throw new Error(`compare ${beforeSha}...${afterSha} truncated (${commits.length}/${cmp.total_commits} commits)`);
    }
    for (const c of commits) {
      if (c?.sha && SHA_RE.test(String(c.sha))) shas.add(String(c.sha));
    }
  }
  return shas;
}

export function fetchOpenPrsGraphql(repo, execGh = gh) {
  const [owner, name] = String(repo).split('/');
  if (!owner || !name) throw new Error(`invalid GH_REPO: ${repo}`);
  const nodes = [];
  let rawMergeQueue;
  let hadGqlErrors = false;
  let openPrsTruncated = false;
  let cursor = null;
  for (let page = 0; page < 10; page++) {
    const args = ['api', 'graphql', '-F', `owner=${owner}`, '-F', `name=${name}`, '-f', `query=${OPEN_PRS_QUERY}`];
    if (cursor) args.push('-F', `cursor=${cursor}`);
    let raw;
    try {
      raw = execGh(args);
    } catch (err) {
      const stdout =
        typeof err?.stdout === 'string'
          ? err.stdout
          : Buffer.isBuffer(err?.stdout)
            ? err.stdout.toString('utf8')
            : '';
      let parsedErrBody = null;
      if (stdout.trim()) {
        try {
          parsedErrBody = JSON.parse(stdout);
        } catch {
          parsedErrBody = null;
        }
      }
      if (parsedErrBody?.data?.repository?.pullRequests) {
        raw = stdout;
      } else if (page > 0) {
        hadGqlErrors = true;
        openPrsTruncated = true;
        const msg = String(err?.stderr ?? err?.message ?? err).trim().slice(0, 200);
        process.stderr.write(
          `restack-open-prs: GraphQL error on page ${page + 1} (${msg}); continuing restack with ${nodes.length} fetched PRs and fail-closed MQ deferral\n`,
        );
        break;
      } else {
        throw err;
      }
    }
    const data = JSON.parse(raw);
    const hasGqlErrors = Array.isArray(data?.errors) && data.errors.length > 0;
    if (hasGqlErrors) {
      hadGqlErrors = true;
      process.stderr.write(
        `restack-open-prs: GraphQL partial error on page ${page + 1} (${data.errors.map((e) => e?.message ?? String(e)).join('; ')}); continuing restack with fail-closed MQ deferral\n`,
      );
    }
    if (page === 0) {
      rawMergeQueue = data?.data?.repository?.mergeQueue;
    }
    const conn = data?.data?.repository?.pullRequests;
    if (!conn) {
      if (page === 0 && hasGqlErrors) {
        throw new Error(`openPrs GraphQL error: ${data.errors.map((e) => e?.message ?? String(e)).join('; ')}`);
      }
      if (page > 0) {
        openPrsTruncated = true;
        process.stderr.write(
          `restack-open-prs: open PR pagination truncated on page ${page + 1} (missing pullRequests connection); continuing restack with ${nodes.length} fetched PRs and fail-closed MQ deferral\n`,
        );
      }
      break;
    }
    nodes.push(...(conn.nodes ?? []));
    if (!conn.pageInfo?.hasNextPage) break;
    if (!conn.pageInfo?.endCursor || page === 9) {
      openPrsTruncated = true;
      process.stderr.write(
        `restack-open-prs: open PR pagination cap/cursor reached at page ${page + 1} (${nodes.length} PRs fetched); continuing restack with fail-closed MQ deferral\n`,
      );
      break;
    }
    cursor = conn.pageInfo.endCursor;
  }
  let mergeQueueCount = null;
  let mergeQueueHasDependabot = null;
  if (!hadGqlErrors && !openPrsTruncated) {
    try {
      const summary = summarizeBaseMergeQueue(rawMergeQueue, {
        baseRef: 'main',
        repo,
        openPrs: nodes,
        openPrsTruncated,
      });
      mergeQueueCount = summary.totalCount;
      mergeQueueHasDependabot = summary.hasDependabot || summary.truncated;
    } catch (err) {
      process.stderr.write(
        `restack-open-prs: mergeQueue state unavailable (${err?.message ?? err}); continuing restack with fail-closed MQ deferral\n`,
      );
    }
  }
  return { nodes, mergeQueueCount, mergeQueueHasDependabot };
}

export function applyRestackTargets(repo, targets, execGh = gh) {
  const results = [];
  for (const t of targets) {
    let retargeted = false;
    let phase = 'issue-check';
    const targetIssueNumber = extractWorkerIssueNumber(t.headRef);
    try {
      if (targetIssueNumber) {
        const orphan = closeOrphanPrIfIssueClosed({ repo, issueNumber: targetIssueNumber, prNum: t.number, execGh });
        if (orphan.closed) {
          results.push({
            number: t.number,
            headRef: t.headRef,
            parentBranch: t.parentBranch,
            retargeted: false,
            status: 'orphan-closed',
            issueNumber: targetIssueNumber,
            reason: orphan.reason,
          });
          continue;
        }
      }
      phase = 'retarget';
      if (t.needsRetarget) {
        execGh(['api', '-X', 'PATCH', `repos/${repo}/pulls/${t.number}`, '-f', 'base=main']);
        retargeted = true;
      }
      phase = 'update-branch';
      execGh([
        'api',
        '-X',
        'PUT',
        `repos/${repo}/pulls/${t.number}/update-branch`,
        '-f',
        `expected_head_sha=${t.headSha}`,
      ]);
      results.push({ number: t.number, headRef: t.headRef, parentBranch: t.parentBranch, retargeted, status: 'updated' });
    } catch (err) {
      const msg = String(err?.stderr ?? err?.message ?? err).trim().slice(0, 300);
      const isStaleSha = /expected head sha|does not match|head branch was modified/i.test(msg);
      const isConflict =
        phase === 'update-branch' && (/merge conflict/i.test(msg) || (/422/i.test(msg) && !isStaleSha));
      const status = phase === 'update-branch' && /merge conflict|422/i.test(msg) ? 'conflict-or-skipped' : 'error';
      let conflictNotified = false;
      if (isConflict && targetIssueNumber) {
        const body = `<!-- harness-v2:restack-conflict pr=#${t.number} --> Stacked child PR #${t.number} (\`${t.headRef}\`) hit a merge conflict while restacking onto \`main\` after parent \`${t.parentBranch}\` merged; requesting merge-conflict recovery.`;
        try {
          execGh(['issue', 'comment', String(targetIssueNumber), '--repo', repo, '--body', body]);
          conflictNotified = true;
        } catch (commentErr) {
          const cmsg = String(commentErr?.stderr ?? commentErr?.message ?? commentErr).trim().slice(0, 200);
          process.stderr.write(
            `restack-open-prs: failed to post restack-conflict on issue #${targetIssueNumber} for PR #${t.number}: ${cmsg}\n`,
          );
        }
      }
      results.push({
        number: t.number,
        headRef: t.headRef,
        parentBranch: t.parentBranch,
        retargeted,
        status,
        ...(conflictNotified ? { conflictNotified: true } : {}),
        error: msg,
      });
    }
  }
  return results;
}

export function selectMergeReadyCandidates({ repo = '', openPrs = [], skipNumbers = new Set() } = {}) {
  const skip = skipNumbers instanceof Set ? skipNumbers : new Set(skipNumbers);
  const workerCandidates = [];
  const dependabotCandidates = [];
  for (const pr of openPrs) {
    if (!pr || pr.isDraft) continue;
    const num = Number(pr.number);
    if (!Number.isInteger(num) || num <= 0 || skip.has(num)) continue;
    if (pr.mergeQueueEntry != null) continue;
    if (String(pr.baseRefName ?? '') !== 'main') continue;
    const headRepo = String(pr.headRepository?.nameWithOwner ?? '');
    const baseRepo = String(pr.baseRepository?.nameWithOwner ?? '');
    if (!headRepo || headRepo !== baseRepo || (repo && headRepo !== repo)) continue;
    const headSha = String(pr.headRefOid ?? '');
    if (!SHA_RE.test(headSha)) continue;
    const headRef = String(pr.headRefName ?? '');
    const autoMergeArmed = pr.autoMergeRequest != null;
    if (headRef.startsWith('agent/issue-')) {
      if (autoMergeArmed && !isConflictingPr(pr) && !isUnknownMergeability(pr)) continue;
      workerCandidates.push({
        number: num,
        headRef,
        headSha,
        autoMergeArmed,
        ...(pr.mergeable !== undefined ? { mergeable: pr.mergeable } : {}),
        ...(pr.mergeStateStatus !== undefined ? { mergeStateStatus: pr.mergeStateStatus } : {}),
      });
      continue;
    }
    if (isGraphqlDependabotPr(pr, { baseRef: 'main', repo })) {
      if (autoMergeArmed || isConflictingPr(pr)) continue;
      dependabotCandidates.push({
        number: num,
        headRef,
        headSha,
        autoMergeArmed: false,
        isDependabot: true,
        ...(pr.mergeable !== undefined ? { mergeable: pr.mergeable } : {}),
        ...(pr.mergeStateStatus !== undefined ? { mergeStateStatus: pr.mergeStateStatus } : {}),
      });
    }
  }
  dependabotCandidates.sort((a, b) => a.number - b.number);
  return [...workerCandidates, ...dependabotCandidates];
}

export function isStuckWorkerConflict(livePr, headSha, { repo = '', hasMergeQueue = false } = {}) {
  if (!livePr) return false;
  if (hasMergeQueue ? livePr.mergeQueueEntry !== null : livePr.mergeQueueEntry != null) return false;
  if (String(livePr.state ?? '').toLowerCase() !== 'open' || livePr.draft) return false;
  if (String(livePr.base?.ref ?? '') !== 'main') return false;
  const headRepo = String(livePr.head?.repo?.full_name ?? '');
  const baseRepo = String(livePr.base?.repo?.full_name ?? '');
  if (!headRepo || headRepo !== baseRepo || (repo && headRepo !== repo)) return false;
  if (String(livePr.head?.sha ?? '') !== headSha) return false;
  if (!extractWorkerIssueNumber(livePr.head?.ref ?? '')) return false;
  if (String(livePr.user?.login ?? '') !== WORKER_BOT_LOGIN) return false;
  const labels = (livePr.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name));
  if (labels.includes(HOLD_MERGE_LABEL)) return false;
  return isConflictingPr(livePr);
}

export function enqueueMergeReadyPrs({
  repo = '',
  openPrs = [],
  skipNumbers = new Set(),
  mergeQueueCount = null,
  mergeQueueHasDependabot = null,
  execGh = gh,
  enforcedChecks = undefined,
  sleepFn = sleepSync,
  mergeablePollDelaysMs = DEFAULT_MERGEABLE_POLL_DELAYS_MS,
  maxTotalPollMs = DEFAULT_MAX_TOTAL_POLL_MS,
  nowMs = Date.now(),
} = {}) {
  const candidates = selectMergeReadyCandidates({ repo, openPrs, skipNumbers });
  if (candidates.length === 0) return [];
  const resolvedEnforced =
    enforcedChecks !== undefined ? enforcedChecks : fetchEnforcedBranchChecks(repo, 'main', { execGh });
  const hasMergeQueue = Boolean(resolvedEnforced?.hasMergeQueue);
  const mergeQueueStateKnown =
    typeof mergeQueueCount === 'number' &&
    Number.isInteger(mergeQueueCount) &&
    mergeQueueCount >= 0 &&
    typeof mergeQueueHasDependabot === 'boolean';
  const mergeQueueUnknown = hasMergeQueue && !mergeQueueStateKnown;
  const skip = skipNumbers instanceof Set ? skipNumbers : new Set(skipNumbers);
  const isSameRepoMainOpenPr = (p) => {
    if (!p || typeof p !== 'object') return false;
    if (String(p.baseRefName ?? '') !== 'main') return false;
    const headRepo = String(p.headRepository?.nameWithOwner ?? '');
    const baseRepo = String(p.baseRepository?.nameWithOwner ?? '');
    return Boolean(headRepo && headRepo === baseRepo && (!repo || headRepo === repo));
  };
  const results = [];
  const externalRunsCache = new Map();
  let disarmedNumbers = new Set();
  let enqueuedWorkerCount = 0;
  let enqueuedAnyThisSweep = false;
  let dependabotEnqueued = false;
  // Reuses the start-of-sweep open-PR / mergeQueue snapshot during candidate evaluation and mergeable polling
  // (avoiding candidate x polls x open-PR pagination multiplication), then performs a live fetchPrMergeQueueState
  // re-read immediately before each execGh(mergeArgs) so mid-sweep Dependabot/worker entries never mix batches.
  const buildPrefetchedBaseMq = (excludePrNumber = null, extraDisarmed = null) => {
    if (mergeQueueUnknown) {
      return {
        totalCount: 0,
        hasDependabot: false,
        armedCount: 0,
        hasArmedDependabot: false,
        truncated: true,
      };
    }
    const excludeNum = Number(excludePrNumber);
    let queuedInOpenPrs = 0;
    let queuedDepInOpenPrs = false;
    let armedCount = 0;
    let hasArmedDependabot = false;
    for (const p of openPrs) {
      if (!p || typeof p !== 'object') continue;
      const num = Number(p.number);
      const isDep = isGraphqlDependabotPr(p, { baseRef: 'main', repo });
      if (p.mergeQueueEntry != null) {
        queuedInOpenPrs += 1;
        if (isDep) queuedDepInOpenPrs = true;
        continue;
      }
      if (Number.isInteger(excludeNum) && excludeNum > 0 && num === excludeNum) continue;
      if (disarmedNumbers.has(num) || extraDisarmed?.has(num)) continue;
      if (p.autoMergeRequest != null && isSameRepoMainOpenPr(p)) {
        armedCount += 1;
        if (isDep) hasArmedDependabot = true;
      }
    }
    const baseQueuedCount = Math.max(typeof mergeQueueCount === 'number' ? mergeQueueCount : 0, queuedInOpenPrs);
    return {
      totalCount: baseQueuedCount + enqueuedWorkerCount + (dependabotEnqueued ? 1 : 0),
      hasDependabot: Boolean(mergeQueueHasDependabot === true || queuedDepInOpenPrs || dependabotEnqueued),
      armedCount,
      hasArmedDependabot,
      truncated: false,
    };
  };
  if (hasMergeQueue && !mergeQueueUnknown) {
    const hasDependabotCandidates = candidates.some((c) => c.isDependabot);
    const candidateNumbers = new Set(candidates.map((c) => c.number));
    const armedToCheck = openPrs.filter((p) => {
      if (!p || p.isDraft || p.mergeQueueEntry != null || p.autoMergeRequest == null) return false;
      const num = Number(p.number);
      if (!Number.isInteger(num) || num <= 0 || skip.has(num)) return false;
      if (!isSameRepoMainOpenPr(p) || !SHA_RE.test(String(p.headRefOid ?? ''))) return false;
      if (isGraphqlDependabotPr(p, { baseRef: 'main', repo })) return true;
      return hasDependabotCandidates && !candidateNumbers.has(num);
    });
    if (armedToCheck.length > 0) {
      const reconciled = reconcileStaleArmedPrs({
        repo,
        armedPrs: armedToCheck,
        enforcedChecks: resolvedEnforced,
        externalRunsCache,
        baseMergeQueueForPr: (num, disarmedSoFar) => buildPrefetchedBaseMq(num, disarmedSoFar),
        execGh,
        nowMs,
      });
      disarmedNumbers = reconciled.disarmedNumbers;
      results.push(...reconciled.entries);
    }
  }
  // Intentionally counts human-armed PRs without the `auto-merge` label (which evaluate to `skip` and are never
  // auto-disarmed), so Dependabot PRs wait behind them until the operator merges, closes, or disarms them.
  const isActiveQueuedOrArmed = (p) =>
    p?.mergeQueueEntry != null ||
    (!disarmedNumbers.has(Number(p?.number)) && isSameRepoMainOpenPr(p) && p?.autoMergeRequest != null);
  const recomputeBaseMqFlags = () => {
    if (!hasMergeQueue) return { depActive: false, anyActive: false };
    const depActive =
      mergeQueueUnknown ||
      mergeQueueHasDependabot === true ||
      openPrs.some((p) => isActiveQueuedOrArmed(p) && isGraphqlDependabotPr(p, { baseRef: 'main', repo }));
    const anyActive =
      mergeQueueUnknown ||
      depActive ||
      (typeof mergeQueueCount === 'number' && mergeQueueCount > 0) ||
      openPrs.some(isActiveQueuedOrArmed);
    return { depActive, anyActive };
  };
  let totalPollMs = 0;
  let { depActive: hasDependabotInMq, anyActive: mergeQueueOccupied } = recomputeBaseMqFlags();
  for (const c of candidates) {
    if (c.isDependabot && (mergeQueueOccupied || dependabotEnqueued)) {
      results.push({
        number: c.number,
        headRef: c.headRef,
        headSha: c.headSha,
        action: 'skip',
        status: 'mq-busy-skipped',
        reason: mergeQueueUnknown
          ? 'main merge queue state unavailable (fail-closed); deferring dependabot PR'
          : dependabotEnqueued
            ? 'at most 1 dependabot PR enqueued per sweep (1-at-a-time serialization)'
            : 'merge queue is non-empty; deferring dependabot PR until queue drains',
      });
      continue;
    }
    if (!c.isDependabot && (hasDependabotInMq || dependabotEnqueued) && !isConflictingPr(c)) {
      results.push({
        number: c.number,
        headRef: c.headRef,
        headSha: c.headSha,
        action: 'skip',
        status: 'mq-busy-skipped',
        reason: mergeQueueUnknown
          ? 'main merge queue state unavailable (fail-closed); deferring non-dependabot PR'
          : 'dependabot PR is in main merge queue; deferring non-dependabot PR until queue drains',
      });
      continue;
    }
    try {
      const candidateIssueNumber = extractWorkerIssueNumber(c.headRef);
      let checkedIssueState;
      if (candidateIssueNumber) {
        const orphan = closeOrphanPrIfIssueClosed({
          repo,
          issueNumber: candidateIssueNumber,
          prNum: c.number,
          execGh,
        });
        if (orphan.closed) {
          results.push({
            number: c.number,
            headRef: c.headRef,
            headSha: c.headSha,
            action: 'close-orphan',
            status: 'orphan-closed',
            issueNumber: candidateIssueNumber,
            reason: orphan.reason,
          });
          continue;
        }
        checkedIssueState = orphan.issueState ?? undefined;
      }
      const prefetchedBaseMergeQueue = hasMergeQueue ? buildPrefetchedBaseMq(c.number) : undefined;
      let evalRes;
      for (let poll = 0; ; poll++) {
        evalRes = evaluateLivePrAutoMerge({
          repo,
          prNum: c.number,
          headSha: c.headSha,
          enforcedChecks: resolvedEnforced,
          skipIfAutoMergeArmed: true,
          externalRunsCache: poll === 0 ? externalRunsCache : null,
          prefetchedBaseMergeQueue,
          execGh,
        });
        const needsMergeablePoll =
          evalRes.decision?.waitKind === 'mergeable' ||
          (evalRes.decision?.action !== 'skip' &&
            evalRes.decision?.waitKind !== 'lookup' &&
            Boolean(evalRes.pr && isUnknownMergeability(evalRes.pr)));
        if (!needsMergeablePoll || poll >= mergeablePollDelaysMs.length) break;
        const remainingPollMs = maxTotalPollMs - totalPollMs;
        if (!Number.isFinite(remainingPollMs) || remainingPollMs <= 0) break;
        const delayMs = Math.min(mergeablePollDelaysMs[poll], remainingPollMs);
        if (!Number.isFinite(delayMs) || delayMs <= 0) break;
        sleepFn(delayMs);
        totalPollMs += delayMs;
      }
      const { decision, mergeArgs, pr: livePr, baseMergeQueue: liveBaseMq } = evalRes;
      let disarmedStale = false;
      if (shouldDisarmArmedPr(decision, livePr, liveBaseMq, { hasMergeQueue })) {
        const disarm = disarmStaleAutoMerge({ repo, prNum: c.number, execGh });
        if (disarm.disarmed) {
          disarmedStale = true;
          disarmedNumbers.add(c.number);
          const refreshed = recomputeBaseMqFlags();
          hasDependabotInMq = refreshed.depActive || dependabotEnqueued;
          mergeQueueOccupied = refreshed.anyActive || enqueuedAnyThisSweep || dependabotEnqueued;
        }
      }
      const issueNumber =
        decision?.action === 'merge-conflict'
          ? decision.issueNumber
          : resolvedEnforced !== null &&
              decision?.waitKind !== 'lookup' &&
              (decision?.action === 'wait' || decision?.action === 'block') &&
              isStuckWorkerConflict(livePr, c.headSha, { repo, hasMergeQueue: Boolean(resolvedEnforced.hasMergeQueue) })
            ? extractWorkerIssueNumber(c.headRef)
            : null;
      if (issueNumber) {
        if (!disarmedStale && livePr?.auto_merge != null && livePr?.mergeQueueEntry == null) {
          const disarm = disarmStaleAutoMerge({ repo, prNum: c.number, execGh });
          if (disarm.disarmed) {
            disarmedStale = true;
            disarmedNumbers.add(c.number);
            const refreshed = recomputeBaseMqFlags();
            hasDependabotInMq = refreshed.depActive || dependabotEnqueued;
            mergeQueueOccupied = refreshed.anyActive || enqueuedAnyThisSweep || dependabotEnqueued;
          }
        }
        const notif = notifyMergeConflict({
          repo,
          issueNumber,
          prNum: c.number,
          headSha: c.headSha,
          execGh,
          nowMs,
          issueState: issueNumber === candidateIssueNumber ? checkedIssueState : undefined,
        });
        if (notif.closedPr) {
          results.push({
            number: c.number,
            headRef: c.headRef,
            headSha: c.headSha,
            action: 'close-orphan',
            status: 'orphan-closed',
            issueNumber,
            reason: notif.reason,
          });
          continue;
        }
        results.push({
          number: c.number,
          headRef: c.headRef,
          headSha: c.headSha,
          action: 'merge-conflict',
          status: notif.notified ? 'conflict-notified' : 'conflict-deduped',
          conflictNotified: notif.notified,
          ...(disarmedStale ? { disarmed: true } : {}),
          reason:
            decision?.action === 'merge-conflict'
              ? decision.reason
              : `PR #${c.number} (${c.headRef}) is CONFLICTING/DIRTY with main (${decision?.action ?? 'unknown'}); requesting merge-conflict recovery`,
        });
        continue;
      }
      if (!mergeArgs) {
        if (decision?.waitKind === 'mq-busy') {
          mergeQueueOccupied = true;
          if (!c.isDependabot) hasDependabotInMq = true;
        }
        results.push({
          number: c.number,
          headRef: c.headRef,
          headSha: c.headSha,
          action: decision.action,
          status: decision?.waitKind === 'mq-busy' ? 'mq-busy-skipped' : decision.action,
          ...(disarmedStale ? { disarmed: true } : {}),
          reason: decision.reason,
        });
        continue;
      }
      if (!c.isDependabot && (hasDependabotInMq || dependabotEnqueued)) {
        results.push({
          number: c.number,
          headRef: c.headRef,
          headSha: c.headSha,
          action: 'skip',
          status: 'mq-busy-skipped',
          reason: mergeQueueUnknown
            ? 'main merge queue state unavailable (fail-closed); deferring non-dependabot PR'
            : 'dependabot PR is in main merge queue; deferring non-dependabot PR until queue drains',
        });
        continue;
      }
      if (hasMergeQueue) {
        let liveMqState;
        try {
          liveMqState = fetchPrMergeQueueState(repo, c.number, 'main', execGh, {
            excludePrNumbers: disarmedNumbers,
          });
        } catch (err) {
          const msg = String(err?.stderr ?? err?.message ?? err).trim().slice(0, 200);
          process.stderr.write(
            `restack-open-prs: pre-enqueue live mergeQueue lookup failed for PR #${c.number} (${msg}); deferring fail-closed\n`,
          );
          results.push({
            number: c.number,
            headRef: c.headRef,
            headSha: c.headSha,
            action: 'skip',
            status: 'mq-busy-skipped',
            reason: 'pre-enqueue live mergeQueue state unavailable (fail-closed); deferring PR',
          });
          continue;
        }
        if (liveMqState.mergeQueueEntry != null) {
          enqueuedAnyThisSweep = true;
          mergeQueueOccupied = true;
          if (c.isDependabot) {
            dependabotEnqueued = true;
            hasDependabotInMq = true;
          } else {
            enqueuedWorkerCount += 1;
          }
          results.push({
            number: c.number,
            headRef: c.headRef,
            headSha: c.headSha,
            action: 'skip',
            status: 'race-skipped',
            reason: 'already queued in merge queue',
          });
          continue;
        }
        const liveBaseMq = liveMqState.baseMergeQueue;
        const liveTruncated = !liveBaseMq || liveBaseMq.truncated;
        const liveDepBlocking = Boolean(liveBaseMq?.hasDependabot || liveBaseMq?.hasArmedDependabot);
        const liveAnyBlocking = Boolean(liveDepBlocking || liveBaseMq?.totalCount > 0 || liveBaseMq?.armedCount > 0);
        if (liveTruncated || (c.isDependabot ? liveAnyBlocking : liveDepBlocking)) {
          if (liveAnyBlocking) mergeQueueOccupied = true;
          if (liveDepBlocking) {
            mergeQueueOccupied = true;
            hasDependabotInMq = true;
          }
          results.push({
            number: c.number,
            headRef: c.headRef,
            headSha: c.headSha,
            action: 'skip',
            status: 'mq-busy-skipped',
            reason: liveTruncated
              ? 'pre-enqueue live mergeQueue state truncated (fail-closed); deferring PR'
              : c.isDependabot
                ? 'live merge queue or armed PR set became non-empty mid-sweep; deferring dependabot PR'
                : 'live dependabot PR entered merge queue or armed mid-sweep; deferring non-dependabot PR',
          });
          continue;
        }
      }
      execGh(mergeArgs);
      enqueuedAnyThisSweep = true;
      mergeQueueOccupied = true;
      if (c.isDependabot) {
        dependabotEnqueued = true;
        hasDependabotInMq = true;
      } else {
        enqueuedWorkerCount += 1;
      }
      results.push({
        number: c.number,
        headRef: c.headRef,
        headSha: c.headSha,
        action: decision.action,
        status: decision.hasMergeQueue || decision.action === 'arm-auto' ? 'enqueued' : 'merged',
        reason: decision.reason,
        mergeArgs,
      });
    } catch (err) {
      const msg = String(err?.stderr ?? err?.message ?? err).trim().slice(0, 300);
      if (/already in(?: the)? merge queue/i.test(msg)) {
        enqueuedAnyThisSweep = true;
        mergeQueueOccupied = true;
        if (c.isDependabot) {
          dependabotEnqueued = true;
          hasDependabotInMq = true;
        } else {
          enqueuedWorkerCount += 1;
        }
      }
      const isBenignRace =
        /already in(?: the)? merge queue|already enabled|already merged|not open|head branch was modified|does not match/i.test(
          msg,
        );
      results.push({
        number: c.number,
        headRef: c.headRef,
        headSha: c.headSha,
        action: isBenignRace ? 'skip' : 'error',
        status: isBenignRace ? 'race-skipped' : 'error',
        error: msg,
      });
    }
  }
  return results;
}

export function restackExitCode(results = [], enqueueResults = []) {
  return [...results, ...enqueueResults].some((r) => r?.status === 'error') ? 1 : 0;
}

function main(argv) {
  const [beforeSha = '', afterSha = ''] = argv;
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
  if (!repo || !SHA_RE.test(afterSha)) {
    process.stderr.write('usage: restack-open-prs.mjs [BEFORE_SHA] AFTER_SHA (requires GH_REPO or GITHUB_REPOSITORY)\n');
    return 2;
  }
  const pushedShas = fetchPushedShas(repo, beforeSha, afterSha);
  const closedPrs = ghApiJson(`repos/${repo}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100`);
  const { nodes: openPrs, mergeQueueCount, mergeQueueHasDependabot } = fetchOpenPrsGraphql(repo);
  const openBaseRefs = new Set(
    openPrs.map((p) => String(p?.baseRefName ?? '')).filter((b) => b && b !== 'main'),
  );
  const openHeadRefs = new Set(
    openPrs.map((p) => String(p?.headRefName ?? '')).filter(Boolean),
  );
  const mergedParents = extractMergedParentBranches(Array.isArray(closedPrs) ? closedPrs : [], pushedShas, {
    openBaseRefs,
    openHeadRefs,
  });
  const targets = mergedParents.size > 0 ? selectRestackTargets({ repo, mergedParents, openPrs }) : [];
  const results = applyRestackTargets(repo, targets);
  const restackedNumbers = new Set(targets.map((t) => t.number));
  const enqueueResults = enqueueMergeReadyPrs({
    repo,
    openPrs,
    skipNumbers: restackedNumbers,
    mergeQueueCount,
    mergeQueueHasDependabot,
  });
  console.log(
    JSON.stringify(
      {
        mergedParents: [...mergedParents.entries()].map(([branch, info]) => ({ branch, ...info })),
        targets,
        results,
        enqueueResults,
      },
      null,
      2,
    ),
  );
  return restackExitCode(results, enqueueResults);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`restack-open-prs: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
