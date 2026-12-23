import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BOT_LOGINS, BRIDGE_CONFIG, FSM_THRESHOLDS } from '../../pm-work/project-bridge/src/config.ts';
import {
  normalizeFailureSignature,
  parseIssueTimeline,
  parsePrTimeline,
  reconcileIssue,
} from '../../pm-work/project-bridge/src/policy.ts';

const T0 = 1_765_000_000_000;
const SHA = (i) => String(i).padStart(40, 'a');

const makeSnap = (overrides = {}) => ({
  issueNumber: 101,
  nodeId: 'I_101',
  state: 'OPEN',
  stateReason: null,
  isTask: true,
  authorTrusted: true,
  hasNeedsOwnerLabel: false,
  openBlockedBy: [],
  projectItemId: 'PVTI_101',
  projectStatus: 'Backlog',
  comments: [],
  openPr: null,
  ...overrides,
});

const makePr = (overrides = {}) => ({
  prNumber: 501,
  headRef: 'agent/issue-101',
  headSha: SHA(1),
  baseRef: 'main',
  isDraft: false,
  mergeable: 'MERGEABLE',
  autoMergeEnabled: false,
  inMergeQueue: false,
  updatedAtMs: T0 - 60_000,
  reviews: [],
  reviewsTruncated: false,
  checkRuns: [],
  checkRunsTruncated: false,
  comments: [],
  hasCodeQlAnnotations: false,
  ...overrides,
});

const dispatchComment = (payload, createdAtMs) => ({
  authorLogin: BOT_LOGINS.bridge,
  body: `<!-- harness-v3:dispatch ${JSON.stringify(payload)} -->\nBridge V3 dispatch`,
  createdAtMs,
});

const reportComment = (payload, createdAtMs) => ({
  authorLogin: BOT_LOGINS.worker,
  body: `<!-- harness-v3:report ${JSON.stringify(payload)} -->\nReport`,
  createdAtMs,
});

describe('policy.ts (pure stateless GitHub-truth reconciliation)', () => {
  it('enforces the 4-line owner invariant: closed->Done, blocked->Backlog, unblocked->Ready/In progress+worker, open PR->In review', () => {
    // 1. Open trusted unblocked Task -> fire worker & move to In progress
    const opened = reconcileIssue(makeSnap({ projectStatus: 'Ready' }), {
      trigger: 'issue.opened',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(opened.desiredStatus, 'In progress');
    assert.equal(opened.effects[0].kind, 'dispatch-worker');
    assert.equal(opened.effects[0].attempt, 1);
    assert.equal(opened.effects[0].modelTier, 'primary');
    assert.equal(opened.effects[1].kind, 'set-project-status');
    assert.equal(opened.effects[1].status, 'In progress');

    // Kill switch ON -> enters Ready, zero dispatches
    const paused = reconcileIssue(makeSnap({ projectStatus: 'Backlog' }), {
      trigger: 'issue.opened',
      killSwitch: true,
      nowMs: T0,
    });
    assert.equal(paused.desiredStatus, 'Ready');
    assert.deepEqual(
      paused.effects.map((e) => `${e.kind}:${e.status ?? ''}`),
      ['set-project-status:Ready'],
    );

    // 2. Open trusted Task with open blockers -> ALWAYS Backlog (fixes fake Ready!)
    const fakeReady = reconcileIssue(makeSnap({ projectStatus: 'Ready', openBlockedBy: [50] }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(fakeReady.desiredStatus, 'Backlog');
    assert.deepEqual(
      fakeReady.effects.map((e) => `${e.kind}:${e.status ?? ''}`),
      ['set-project-status:Backlog'],
    );

    // Untrusted / non-Task -> ignored completely
    assert.equal(
      reconcileIssue(makeSnap({ authorTrusted: false }), { trigger: 'issue.opened', killSwitch: false, nowMs: T0 })
        .effects.length,
      0,
    );
    assert.equal(
      reconcileIssue(makeSnap({ isTask: false }), { trigger: 'issue.opened', killSwitch: false, nowMs: T0 }).effects
        .length,
      0,
    );

    // 3. Open PR with checks pending -> In review
    const inReview = reconcileIssue(
      makeSnap({
        projectStatus: 'In progress',
        openPr: makePr({
          checkRuns: [{ id: 1, name: BRIDGE_CONFIG.llmReviewCheckName, status: 'in_progress', conclusion: null }],
        }),
      }),
      { trigger: 'pr.opened', killSwitch: false, nowMs: T0 },
    );
    assert.equal(inReview.desiredStatus, 'In review');
    assert.deepEqual(
      inReview.effects.map((e) => `${e.kind}:${e.status ?? ''}`),
      ['set-project-status:In review'],
    );

    // 4. Closed completed Task -> Done + pm replenish; closed with orphan PR -> closes orphan PR
    const closed = reconcileIssue(makeSnap({ state: 'CLOSED', stateReason: 'completed', projectStatus: 'In review' }), {
      trigger: 'issue.closed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(closed.desiredStatus, 'Done');
    assert.equal(
      closed.effects.some((e) => e.kind === 'set-project-status' && e.status === 'Done'),
      true,
    );
    assert.equal(
      closed.effects.some((e) => e.kind === 'dispatch-pm' && e.mode === 'replenish'),
      true,
    );

    const orphan = reconcileIssue(makeSnap({ state: 'CLOSED', projectStatus: 'Done', openPr: makePr() }), {
      trigger: 'pr.opened',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      orphan.effects.some((e) => e.kind === 'close-orphan-pr' && e.prNumber === 501),
      true,
    );
  });

  it('prevents duplicate runs while active (<180m) and recovers stale runs (>=180m) from GitHub comments', () => {
    const activeSnap = makeSnap({
      projectStatus: 'In progress',
      comments: [
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: 1,
            model_tier: 'primary',
            reason: 'opened',
            idempotency_key: 'worker:101:1',
          },
          T0 - 60 * 60_000,
        ),
      ],
    });
    const activeRes = reconcileIssue(activeSnap, { trigger: 'cron', killSwitch: false, nowMs: T0 });
    assert.equal(activeRes.desiredStatus, 'In progress');
    assert.equal(activeRes.effects.length, 0);

    const staleSnap = makeSnap({
      projectStatus: 'In progress',
      comments: [
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: 1,
            model_tier: 'primary',
            reason: 'opened',
            idempotency_key: 'worker:101:1',
          },
          T0 - FSM_THRESHOLDS.staleRecoveryMs - 1,
        ),
      ],
    });
    const staleRes = reconcileIssue(staleSnap, { trigger: 'cron', killSwitch: false, nowMs: T0 });
    assert.equal(
      staleRes.effects.some((e) => e.kind === 'dispatch-worker' && e.attempt === 2),
      true,
    );
  });

  it('enforces L-113 single OPENCODE_MODEL_SLOW escalation, L-134 halt caps, stage=spec fast-halt, infra backoff/loop, and L-126 decompose', () => {
    // stage=spec -> immediate halt, zero retries
    const specSnap = makeSnap({
      projectStatus: 'In progress',
      comments: [
        dispatchComment(
          { target: 'worker', issue: 101, attempt: 1, model_tier: 'primary', idempotency_key: 'worker:101:1' },
          T0 - 20_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 101,
            attempt: 1,
            stage: 'spec',
            signature: 'deadbeef01234567',
            idempotency_key: 'worker:101:1',
          },
          T0 - 10_000,
        ),
      ],
    });
    const specRes = reconcileIssue(specSnap, { trigger: 'worker.failed', killSwitch: false, nowMs: T0 });
    assert.equal(specRes.haltedReason, 'spec_invalid');
    assert.equal(
      specRes.effects.some((e) => e.kind === 'add-label' && e.label === 'needs-owner'),
      true,
    );
    assert.equal(
      specRes.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    // Decompose at 3rd substantive failure (distinct signatures)
    const threeFailComments = [];
    for (let i = 1; i <= 3; i++) {
      threeFailComments.push(
        dispatchComment(
          { target: 'worker', issue: 101, attempt: i, model_tier: 'primary', idempotency_key: `worker:101:${i}` },
          T0 - (10 - i) * 60_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 101,
            attempt: i,
            stage: 'judge',
            signature: `000000000000000${i}`,
            idempotency_key: `worker:101:${i}`,
          },
          T0 - (10 - i) * 60_000 + 10_000,
        ),
      );
    }
    const decRes = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: threeFailComments }), {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      decRes.effects.some((e) => e.kind === 'dispatch-pm' && e.mode === 'decompose'),
      true,
    );

    // 4 identical failures -> first hit escalates to slow (L-113); next identical failure after slow halts!
    const identicalComments = [];
    for (let i = 1; i <= 4; i++) {
      identicalComments.push(
        dispatchComment(
          { target: 'worker', issue: 101, attempt: i, model_tier: 'primary', idempotency_key: `worker:101:${i}` },
          T0 - (20 - i) * 60_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 101,
            attempt: i,
            stage: 'agent',
            signature: 'abcd1234abcd1234',
            idempotency_key: `worker:101:${i}`,
          },
          T0 - (20 - i) * 60_000 + 5_000,
        ),
      );
    }
    const slowRes = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: identicalComments }), {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      slowRes.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow' && e.attempt === 5),
      true,
    );

    const afterSlowComments = [
      ...identicalComments,
      dispatchComment(
        { target: 'worker', issue: 101, attempt: 5, model_tier: 'slow', idempotency_key: 'worker:101:5' },
        T0 - 30_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: 5,
          stage: 'agent',
          signature: 'abcd1234abcd1234',
          idempotency_key: 'worker:101:5',
        },
        T0 - 10_000,
      ),
    ];
    const haltRes = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: afterSlowComments }), {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(haltRes.haltedReason, 'identical_failure');
    assert.equal(
      haltRes.effects.some((e) => e.kind === 'add-label' && e.label === 'needs-owner'),
      true,
    );
    assert.equal(
      haltRes.effects.some((e) => e.kind === 'set-project-status' && e.status === 'Backlog'),
      true,
    );

    // Infra backoff (<60s -> Ready, >60s -> retry) and 8x identical infra -> infra_loop halt
    const infraRecent = makeSnap({
      projectStatus: 'In progress',
      comments: [
        dispatchComment(
          { target: 'worker', issue: 101, attempt: 1, model_tier: 'primary', idempotency_key: 'worker:101:1' },
          T0 - 30_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 101,
            attempt: 1,
            stage: 'infra',
            signature: '1111222233334444',
            idempotency_key: 'worker:101:1',
          },
          T0 - 10_000,
        ),
      ],
    });
    assert.equal(
      reconcileIssue(infraRecent, { trigger: 'worker.failed', killSwitch: false, nowMs: T0 }).desiredStatus,
      'Ready',
    );
    assert.equal(
      reconcileIssue(infraRecent, {
        trigger: 'cron',
        killSwitch: false,
        nowMs: T0 + FSM_THRESHOLDS.infraRetryBackoffMs,
      }).effects.some((e) => e.kind === 'dispatch-worker' && e.attempt === 2),
      true,
    );

    const infraLoopComments = [];
    for (let i = 1; i <= FSM_THRESHOLDS.maxIdenticalInfraFailures; i++) {
      infraLoopComments.push(
        dispatchComment(
          { target: 'worker', issue: 101, attempt: i, model_tier: 'primary', idempotency_key: `worker:101:${i}` },
          T0 - (30 - i) * 60_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 101,
            attempt: i,
            stage: 'infra',
            signature: '9999888877776666',
            idempotency_key: `worker:101:${i}`,
          },
          T0 - (30 - i) * 60_000 + 5_000,
        ),
      );
    }
    const infraHalt = reconcileIssue(makeSnap({ comments: infraLoopComments }), {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(infraHalt.haltedReason, 'infra_loop');
  });

  it('handles open PR lifecycle: MQ guard, conflict/CR/CI fix, auto-merge dispatch, missing review ensure, and operator reset', () => {
    // PR in Merge Queue -> ALWAYS In review, zero worker dispatches even if checks/conflict signal arrives
    const mqRes = reconcileIssue(
      makeSnap({
        projectStatus: 'In progress',
        openPr: makePr({ inMergeQueue: true, mergeable: 'CONFLICTING' }),
      }),
      { trigger: 'pr.conflict', killSwitch: false, nowMs: T0 },
    );
    assert.equal(mqRes.desiredStatus, 'In review');
    assert.equal(
      mqRes.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    // PR CONFLICTING -> In progress + merge-conflict worker dispatch
    const conflictRes = reconcileIssue(
      makeSnap({ projectStatus: 'In review', openPr: makePr({ mergeable: 'CONFLICTING' }) }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 },
    );
    assert.equal(conflictRes.desiredStatus, 'In progress');
    assert.equal(conflictRes.effects[0].kind, 'dispatch-worker');
    assert.equal(conflictRes.effects[0].reason, 'merge-conflict');

    // PR CHANGES_REQUESTED on live headSha -> In progress + review-sendback worker; 10 distinct SHAs -> slow -> cr_pingpong halt
    const crPr = makePr({
      headSha: SHA(10),
      reviews: Array.from({ length: 10 }, (_, idx) => ({
        authorLogin: BOT_LOGINS.review,
        state: 'CHANGES_REQUESTED',
        commitOid: SHA(idx + 1),
        submittedAtMs: T0 - (10 - idx) * 60_000,
      })),
    });
    const crSlow = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: crPr }), {
      trigger: 'review.changes_requested',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      crSlow.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow'),
      true,
    );

    const crHalt = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        openPr: crPr,
        comments: [
          dispatchComment(
            { target: 'worker', issue: 101, attempt: 1, model_tier: 'slow', idempotency_key: 'worker:101:1' },
            T0 - 90_000,
          ),
          reportComment(
            { event: 'worker.pr_opened', issue: 101, attempt: 1, pr: 501, idempotency_key: 'worker:101:1' },
            T0 - 70_000,
          ),
        ],
      }),
      { trigger: 'review.changes_requested', killSwitch: false, nowMs: T0 },
    );
    assert.equal(crHalt.haltedReason, 'cr_pingpong');

    // PR oc-pm APPROVED + required checks green + auto_merge == null -> dispatch review-recheck auto-merge
    const greenPr = makePr({
      reviews: [{ authorLogin: BOT_LOGINS.review, state: 'APPROVED', commitOid: SHA(1), submittedAtMs: T0 - 30_000 }],
      checkRuns: [{ id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' }],
    });
    const mergeRes = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: greenPr }), {
      trigger: 'check_suite',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(mergeRes.desiredStatus, 'In review');
    assert.equal(
      mergeRes.effects.some((e) => e.kind === 'dispatch-review' && e.mode === 'auto-merge'),
      true,
    );

    // Open PR missing LLM Code Review after 3m grace -> dispatches review-recheck mode=review
    const missingReviewPr = makePr({
      updatedAtMs: T0 - FSM_THRESHOLDS.reviewEnsureGraceMs - 10_000,
      checkRuns: [{ id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' }],
    });
    const ensureRes = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: missingReviewPr }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      ensureRes.effects.some((e) => e.kind === 'dispatch-review' && e.mode === 'review'),
      true,
    );

    // Operator reset clears needs-owner and launches fresh primary worker
    const resetRes = reconcileIssue(
      makeSnap({
        hasNeedsOwnerLabel: true,
        projectStatus: 'Backlog',
        comments: [
          dispatchComment(
            { target: 'worker', issue: 101, attempt: 4, model_tier: 'slow', idempotency_key: 'worker:101:4' },
            T0 - 120_000,
          ),
          reportComment(
            {
              event: 'worker.failed',
              issue: 101,
              attempt: 4,
              stage: 'spec',
              signature: 'deadbeef00001111',
              idempotency_key: 'worker:101:4',
            },
            T0 - 60_000,
          ),
          { authorLogin: 'pycabbage', body: '@oc-bridge reset', createdAtMs: T0 - 1000 },
        ],
      }),
      { trigger: 'operator.reset', senderTrusted: true, killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      resetRes.effects.some((e) => e.kind === 'remove-label' && e.label === 'needs-owner'),
      true,
    );
    assert.equal(
      resetRes.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'primary' && e.attempt === 5),
      true,
    );
  });

  it('normalizes failure signatures and parses issue/PR timelines deterministically', () => {
    assert.equal(
      normalizeFailureSignature('FAIL 2026-12-20T01:02:03Z abcdef1234 at file.ts:42:10 (150ms)'),
      'fail <ts> <sha> at file.ts:<loc> (<num>)',
    );
    const prTl = parsePrTimeline(
      [
        dispatchComment(
          {
            target: 'review-recheck',
            pr: 501,
            head_sha: SHA(1),
            mode: 'auto-merge',
            reason: 'dequeued-recheck',
            idempotency_key: 'review:recheck:deq:501:1',
          },
          T0 - 10_000,
        ),
      ],
      SHA(1),
    );
    assert.equal(prTl.dequeuedRecheckCount, 1);
    const issueTl = parseIssueTimeline([], [], T0);
    assert.equal(issueTl.maxAttempt, 0);
  });
});
