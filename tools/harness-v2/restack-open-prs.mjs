#!/usr/bin/env node
// tools/harness-v2/restack-open-prs.mjs [BEFORE_SHA] [AFTER_SHA]
// Invoked on push: main (via oc-worker App token) to:
// 1) retarget and update-branch ONLY true stacked child agent/issue-* PRs whose parent branch just merged into main, and
// 2) sweep open same-repo agent/issue-* PRs targeting main via auto-merge-gate.mjs to enqueue merge-ready PRs.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HOLD_MERGE_LABEL,
  closeOrphanPrIfIssueClosed,
  evaluateLivePrAutoMerge,
  extractWorkerIssueNumber,
  fetchEnforcedBranchChecks,
  isConflictingPr,
  isUnknownMergeability,
  notifyMergeConflict,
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

function fetchOpenPrsGraphql(repo) {
  const [owner, name] = String(repo).split('/');
  if (!owner || !name) throw new Error(`invalid GH_REPO: ${repo}`);
  const nodes = [];
  let cursor = null;
  for (let page = 0; page < 10; page++) {
    const args = ['api', 'graphql', '-F', `owner=${owner}`, '-F', `name=${name}`, '-f', `query=${OPEN_PRS_QUERY}`];
    if (cursor) args.push('-F', `cursor=${cursor}`);
    const data = JSON.parse(gh(args));
    const conn = data?.data?.repository?.pullRequests;
    if (!conn) break;
    nodes.push(...(conn.nodes ?? []));
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  return nodes;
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
  const candidates = [];
  for (const pr of openPrs) {
    if (!pr || pr.isDraft) continue;
    const num = Number(pr.number);
    if (!Number.isInteger(num) || num <= 0 || skip.has(num)) continue;
    if (pr.mergeQueueEntry != null) continue;
    const autoMergeArmed = pr.autoMergeRequest != null;
    if (autoMergeArmed && !isConflictingPr(pr) && !isUnknownMergeability(pr)) continue;
    if (String(pr.baseRefName ?? '') !== 'main') continue;
    const headRef = String(pr.headRefName ?? '');
    if (!headRef.startsWith('agent/issue-')) continue;
    const headRepo = String(pr.headRepository?.nameWithOwner ?? '');
    const baseRepo = String(pr.baseRepository?.nameWithOwner ?? '');
    if (!headRepo || headRepo !== baseRepo || (repo && headRepo !== repo)) continue;
    const headSha = String(pr.headRefOid ?? '');
    if (!SHA_RE.test(headSha)) continue;
    candidates.push({
      number: num,
      headRef,
      headSha,
      autoMergeArmed,
      ...(pr.mergeable !== undefined ? { mergeable: pr.mergeable } : {}),
      ...(pr.mergeStateStatus !== undefined ? { mergeStateStatus: pr.mergeStateStatus } : {}),
    });
  }
  return candidates;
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
  const results = [];
  let totalPollMs = 0;
  for (const c of candidates) {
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
      let evalRes;
      for (let poll = 0; ; poll++) {
        evalRes = evaluateLivePrAutoMerge({
          repo,
          prNum: c.number,
          headSha: c.headSha,
          enforcedChecks: resolvedEnforced,
          skipIfAutoMergeArmed: true,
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
      const { decision, mergeArgs, pr: livePr } = evalRes;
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
          reason:
            decision?.action === 'merge-conflict'
              ? decision.reason
              : `PR #${c.number} (${c.headRef}) is CONFLICTING/DIRTY with main (${decision?.action ?? 'unknown'}); requesting merge-conflict recovery`,
        });
        continue;
      }
      if (!mergeArgs) {
        results.push({
          number: c.number,
          headRef: c.headRef,
          headSha: c.headSha,
          action: decision.action,
          status: decision.action,
          reason: decision.reason,
        });
        continue;
      }
      execGh(mergeArgs);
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
  const openPrs = fetchOpenPrsGraphql(repo);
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
  const enqueueResults = enqueueMergeReadyPrs({ repo, openPrs, skipNumbers: restackedNumbers });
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
