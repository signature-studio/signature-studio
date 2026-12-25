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
  commentsTruncated: false,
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
  commentsTruncated: false,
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

const assertFullHaltEffects = (res, expectedReason) => {
  assert.equal(res.haltedReason, expectedReason);
  assert.equal(res.desiredStatus, 'Backlog');
  assert.equal(
    res.effects.some((e) => e.kind === 'add-label' && e.label === BRIDGE_CONFIG.needsOwnerLabel),
    true,
    `${expectedReason} halt must emit add-label needs-owner`,
  );
  assert.equal(
    res.effects.some((e) => e.kind === 'set-project-status' && e.status === 'Backlog'),
    true,
    `${expectedReason} halt must emit set-project-status Backlog`,
  );
  assert.equal(
    res.effects.some((e) => e.kind === 'post-comment' && e.body.includes(BRIDGE_CONFIG.haltMarkerPrefix)),
    true,
    `${expectedReason} halt must emit halt post-comment with haltMarkerPrefix`,
  );
  assert.equal(
    res.effects.some((e) => e.kind === 'dispatch-worker'),
    false,
    `${expectedReason} halt must never dispatch worker`,
  );
};

describe('policy.ts (pure stateless GitHub-truth reconciliation)', () => {
  it('enforces the 4-line owner invariant: closed->Done, blocked->Backlog, unblocked->Ready/In progress+worker, open PR->In review', () => {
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

    // Fake Ready with open blocker -> Backlog (never Ready!)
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

    const inReview = reconcileIssue(
      makeSnap({
        projectStatus: 'In progress',
        openPr: makePr({
          checkRuns: [
            {
              id: 1,
              name: BRIDGE_CONFIG.llmReviewCheckName,
              status: 'in_progress',
              conclusion: null,
            },
          ],
        }),
      }),
      { trigger: 'pr.opened', killSwitch: false, nowMs: T0 },
    );
    assert.equal(inReview.desiredStatus, 'In review');
    assert.deepEqual(
      inReview.effects.map((e) => `${e.kind}:${e.status ?? ''}`),
      ['set-project-status:In review'],
    );

    // Closed completed trusted Task -> Done + pm replenish; closed with orphan PR -> close-orphan-pr
    const closed = reconcileIssue(makeSnap({ state: 'CLOSED', stateReason: 'completed', projectStatus: 'In review' }), {
      trigger: 'issue.closed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(closed.desiredStatus, 'Done');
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

  it('enforces trust-boundary negatives (L-111 / HRN-03): rejects untrusted reset, non-Task, untrusted author, blocked reset, and not_planned/untrusted replenish', () => {
    // Untrusted sender cannot reset needs-owner task; trusted operator reset removes needs-owner and launches worker
    const untrustedReset = reconcileIssue(makeSnap({ hasNeedsOwnerLabel: true, projectStatus: 'Backlog' }), {
      trigger: 'operator.reset',
      senderTrusted: false,
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      untrustedReset.effects.some((e) => e.kind === 'dispatch-worker' || e.kind === 'remove-label'),
      false,
    );

    const trustedReset = reconcileIssue(makeSnap({ hasNeedsOwnerLabel: true, projectStatus: 'Backlog' }), {
      trigger: 'operator.reset',
      senderTrusted: true,
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(trustedReset.desiredStatus, 'In progress');
    assert.equal(
      trustedReset.effects.some((e) => e.kind === 'remove-label' && e.label === 'needs-owner'),
      true,
    );
    assert.equal(
      trustedReset.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'operator-reset'),
      true,
    );

    // Untrusted author or non-Task never launches even with trusted operator reset or project.moved_to_ready (L-111)
    for (const bad of [makeSnap({ authorTrusted: false }), makeSnap({ isTask: false })]) {
      for (const trig of ['operator.reset', 'project.moved_to_ready']) {
        const r = reconcileIssue(bad, {
          trigger: trig,
          senderTrusted: true,
          killSwitch: false,
          nowMs: T0,
        });
        assert.equal(r.effects.length, 0, `${trig} must reject non-Task / untrusted author`);
      }
    }

    // Blocked task rejects project.moved_to_ready and snaps to Backlog
    const blockedMove = reconcileIssue(makeSnap({ openBlockedBy: [88], projectStatus: 'Ready' }), {
      trigger: 'project.moved_to_ready',
      senderTrusted: true,
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(blockedMove.desiredStatus, 'Backlog');
    assert.equal(
      blockedMove.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    // Non-stale in-flight worker run (<= 180m): BOTH project.moved_to_ready AND `@oc-bridge reset`
    // comment MUST be no-ops with 0 dispatch-worker effects (and leave activeRun intact for cron!),
    // while stale (> 180m) runs remain resettable!
    const inFlightComments = [
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 1,
          model_tier: 'primary',
          idempotency_key: 'worker:101:1',
        },
        T0 - 15 * 60_000,
      ),
    ];
    for (const [trig, comments] of [
      ['project.moved_to_ready', inFlightComments],
      [
        'operator.reset',
        [...inFlightComments, { authorLogin: 'pycabbage', body: '@oc-bridge reset', createdAtMs: T0 }],
      ],
    ]) {
      const noConcurrent = reconcileIssue(makeSnap({ projectStatus: 'In progress', openPr: null, comments }), {
        trigger: trig,
        senderTrusted: true,
        killSwitch: false,
        nowMs: T0,
      });
      assert.equal(noConcurrent.reason, 'operator-reset-active-run-in-flight');
      assert.deepEqual(noConcurrent.effects, [], `${trig} during in-flight run must emit 0 dispatch-worker effects`);
      // Subsequent cron tick still sees activeRun in flight -> 0 concurrent launches!
      const cronAfterIgnoredReset = reconcileIssue(makeSnap({ projectStatus: 'In progress', openPr: null, comments }), {
        trigger: 'cron',
        killSwitch: false,
        nowMs: T0 + 120_000,
      });
      assert.equal(cronAfterIgnoredReset.reason, 'active-run-in-flight');
      assert.deepEqual(cronAfterIgnoredReset.effects, []);
    }
    const staleResettable = reconcileIssue(
      makeSnap({
        projectStatus: 'In progress',
        openPr: null,
        comments: [
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: 1,
              model_tier: 'primary',
              idempotency_key: 'worker:101:1',
            },
            T0 - FSM_THRESHOLDS.staleRecoveryMs - 60_000,
          ),
          { authorLogin: 'pycabbage', body: '@oc-bridge reset', createdAtMs: T0 },
        ],
      }),
      { trigger: 'operator.reset', senderTrusted: true, killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      staleResettable.effects.some(
        (e) => e.kind === 'dispatch-worker' && e.attempt === 2 && e.reason === 'operator-reset',
      ),
      true,
      'stale (>180m) run must still be resettable via @oc-bridge reset',
    );

    // HRN-03: not_planned closed Task, untrusted closed Task, or non-Task closed issue MUST NOT dispatch pm replenish
    const notPlannedClose = reconcileIssue(
      makeSnap({ state: 'CLOSED', stateReason: 'not_planned', projectStatus: 'In progress' }),
      { trigger: 'issue.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      notPlannedClose.effects.some((e) => e.kind === 'dispatch-pm'),
      false,
    );

    const untrustedClose = reconcileIssue(
      makeSnap({
        state: 'CLOSED',
        stateReason: 'completed',
        authorTrusted: false,
        projectStatus: 'In progress',
      }),
      { trigger: 'issue.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      untrustedClose.effects.some((e) => e.kind === 'dispatch-pm'),
      false,
    );

    const nonTaskClose = reconcileIssue(
      makeSnap({
        state: 'CLOSED',
        stateReason: 'completed',
        isTask: false,
        projectStatus: 'In progress',
      }),
      { trigger: 'issue.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      nonTaskClose.effects.some((e) => e.kind === 'dispatch-pm'),
      false,
    );
  });

  it('enforces ADR-002 strict >180m stale boundary, Bug B (#2381/#2387) stale attempt protection, and truncated-comments fail-closed', () => {
    // Exact 180m -> STILL active (0 effects); 180m + 1ms -> recovers
    const exact180 = makeSnap({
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
          T0 - FSM_THRESHOLDS.staleRecoveryMs,
        ),
      ],
    });
    assert.equal(reconcileIssue(exact180, { trigger: 'cron', killSwitch: false, nowMs: T0 }).effects.length, 0);

    const past180 = makeSnap({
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
    assert.equal(
      reconcileIssue(past180, { trigger: 'cron', killSwitch: false, nowMs: T0 }).effects.some(
        (e) => e.kind === 'dispatch-worker' && e.attempt === 2,
      ),
      true,
    );

    // ADR-002 / L-130: repeated >180m ghost recoveries count toward substantiveFailures (12 -> slow -> 13 -> substantive_cap halt!)
    const ghostComments12 = Array.from({ length: FSM_THRESHOLDS.maxSubstantiveFailures }, (_, idx) =>
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: idx + 1,
          model_tier: 'primary',
          reason: idx === 0 ? 'opened' : 'stale-recovery',
          idempotency_key: `worker:101:${idx + 1}`,
        },
        T0 - (FSM_THRESHOLDS.maxSubstantiveFailures - idx) * (FSM_THRESHOLDS.staleRecoveryMs + 60_000),
      ),
    );
    assert.equal(
      parseIssueTimeline(ghostComments12, [], T0).substantiveFailures,
      FSM_THRESHOLDS.maxSubstantiveFailures - 1,
      'each superseded ghost run must increment substantiveFailures',
    );
    const ghost12Slow = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: ghostComments12 }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      ghost12Slow.effects.some(
        (e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow' && e.reason === 'stale-lease-slow',
      ),
      true,
    );
    const ghost13Comments = [
      ...ghostComments12,
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 13,
          model_tier: 'slow',
          reason: 'stale-lease-slow',
          idempotency_key: 'worker:101:13',
        },
        T0 - FSM_THRESHOLDS.staleRecoveryMs - 1,
      ),
    ];
    const ghost13Halt = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: ghost13Comments }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0,
    });
    assertFullHaltEffects(ghost13Halt, 'substantive_cap');

    // Bug B (#2381/#2387): late report from attempt 1 MUST NOT complete/rewind active attempt 2 or trigger spec halt
    const staleReportSnap = makeSnap({
      projectStatus: 'In progress',
      comments: [
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: 1,
            model_tier: 'primary',
            idempotency_key: 'worker:101:1',
          },
          T0 - 200 * 60_000,
        ),
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: 2,
            model_tier: 'primary',
            idempotency_key: 'worker:101:2',
          },
          T0 - 5 * 60_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 101,
            attempt: 1,
            stage: 'spec',
            signature: 'deadbeef00001111',
            idempotency_key: 'worker:101:1',
          },
          T0 - 10_000,
        ),
      ],
    });
    const staleReportRes = reconcileIssue(staleReportSnap, {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(staleReportRes.reason, 'active-run-in-flight');
    assert.equal(staleReportRes.effects.length, 0);

    // Bug B (#2381/#2387) live PR variant: un-reported new attempt 2 is in-flight while older open PR
    // remains on GitHub -> across pr.opened / worker.pr_opened / cron / operator.sendback, MUST stay
    // 'In progress' with 0 effects (NEVER rewind to 'In review'!).
    const livePrInFlightSnap = makeSnap({
      projectStatus: 'In progress',
      openPr: makePr({ headSha: SHA(2) }),
      comments: [
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: 1,
            model_tier: 'primary',
            idempotency_key: 'worker:101:1',
          },
          T0 - 20 * 60_000,
        ),
        reportComment(
          {
            event: 'worker.pr_opened',
            issue: 101,
            attempt: 1,
            pr: 501,
            head_sha: SHA(2),
            idempotency_key: 'worker:101:1',
          },
          T0 - 15 * 60_000,
        ),
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: 2,
            model_tier: 'primary',
            reason: 'ci-failure',
            idempotency_key: 'worker:101:2',
          },
          T0 - 5 * 60_000,
        ),
      ],
    });
    for (const trig of ['pr.opened', 'worker.pr_opened', 'cron', 'operator.sendback']) {
      const r = reconcileIssue(livePrInFlightSnap, {
        trigger: trig,
        senderTrusted: true,
        killSwitch: false,
        nowMs: T0,
      });
      assert.equal(
        r.desiredStatus,
        'In progress',
        `Bug B live PR: ${trig} must NOT rewind in-flight attempt to In review`,
      );
      assert.equal(r.reason, 'active-run-in-flight');
      assert.deepEqual(r.effects, []);
    }

    // Truncated comments or unknown open PR state MUST fail closed (zero mutating effects)
    const truncRes = reconcileIssue(makeSnap({ projectStatus: 'Ready', commentsTruncated: true }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(truncRes.reason, 'comments-truncated-fail-closed');
    assert.equal(truncRes.effects.length, 0);

    const unknownPrRes = reconcileIssue(makeSnap({ projectStatus: 'Ready', openPrUnknown: true }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(unknownPrRes.reason, 'open-pr-unknown-fail-closed');
    assert.equal(unknownPrRes.effects.length, 0);
  });

  it('enforces L-113 single slow escalation, L-134 substantive_cap (12) / identical_failure (4) / cr_pingpong (10), L-126 decompose cap (3), stage=spec, and infra_loop (8)', () => {
    // stage=spec -> immediate halt, 0 retries
    const specSnap = makeSnap({
      projectStatus: 'In progress',
      comments: [
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: 1,
            model_tier: 'primary',
            idempotency_key: 'worker:101:1',
          },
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
    const specRes = reconcileIssue(specSnap, {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0,
    });
    assertFullHaltEffects(specRes, 'spec_invalid');
    assert.equal(
      parseIssueTimeline(specSnap.comments, [], T0).substantiveFailures,
      0,
      'ADR-006: stage=spec failure MUST NOT increment substantiveFailures',
    );

    // L-126 decompose fires at substantive=3 and MUST stop once maxDecomposeRequests=3 is reached
    const mkSubstantiveComments = (count, priorDecomposes = 0) => {
      const list = [];
      for (let i = 1; i <= count; i++) {
        list.push(
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: i,
              model_tier: 'primary',
              idempotency_key: `worker:101:${i}`,
            },
            T0 - (100 - i) * 60_000,
          ),
          reportComment(
            {
              event: 'worker.failed',
              issue: 101,
              attempt: i,
              stage: 'judge',
              signature: String(i).padStart(16, '0'),
              idempotency_key: `worker:101:${i}`,
            },
            T0 - (100 - i) * 60_000 + 5_000,
          ),
        );
        if (i % 3 === 0 && i / 3 <= priorDecomposes) {
          list.push(
            dispatchComment(
              {
                target: 'pm',
                issue: 101,
                mode: 'decompose',
                idempotency_key: `pm:decompose:101:${i}:${i / 3}`,
              },
              T0 - (100 - i) * 60_000 + 10_000,
            ),
            reportComment(
              {
                event: 'pm.done',
                issue: 101,
                prereqs: [],
                idempotency_key: `pm:decompose:101:${i}:${i / 3}`,
              },
              T0 - (100 - i) * 60_000 + 15_000,
            ),
          );
        }
      }
      return list;
    };
    const decAt3 = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: mkSubstantiveComments(3, 0) }), {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0,
    });
    const decFx1 = decAt3.effects.find((e) => e.kind === 'dispatch-pm' && e.mode === 'decompose');
    assert.ok(decFx1);
    assert.equal(decFx1.idempotencyKey, 'pm:decompose:101:3:1');

    // Bug A regression: repeated pm decompose across an operator reset cycle MUST emit a distinct
    // monotonic idempotencyKey (`pm:decompose:<issue>:<attempt>:<count>`)
    const afterResetComments = [
      ...mkSubstantiveComments(3, 1),
      { authorLogin: 'pycabbage', body: '@oc-bridge reset', createdAtMs: T0 - 50 * 60_000 },
      ...[4, 5, 6].flatMap((i) => [
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: i,
            model_tier: 'primary',
            idempotency_key: `worker:101:${i}`,
          },
          T0 - (40 - i) * 60_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 101,
            attempt: i,
            stage: 'judge',
            signature: String(i + 50).padStart(16, '0'),
            idempotency_key: `worker:101:${i}`,
          },
          T0 - (40 - i) * 60_000 + 5_000,
        ),
      ]),
    ];
    const decAfterReset = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: afterResetComments }), {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0,
    });
    const decFx2 = decAfterReset.effects.find((e) => e.kind === 'dispatch-pm' && e.mode === 'decompose');
    assert.ok(decFx2);
    assert.equal(decFx2.idempotencyKey, 'pm:decompose:101:6:1');
    assert.notEqual(decFx2.idempotencyKey, decFx1.idempotencyKey);

    // At 9 substantive failures with 3 prior decomposes already used -> NO 4th decompose! Launches worker instead.
    const decCapped = reconcileIssue(
      makeSnap({
        projectStatus: 'In progress',
        comments: mkSubstantiveComments(9, FSM_THRESHOLDS.maxDecomposeRequests),
      }),
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      decCapped.effects.some((e) => e.kind === 'dispatch-pm' && e.mode === 'decompose'),
      false,
    );
    assert.equal(
      decCapped.effects.some((e) => e.kind === 'dispatch-worker' && e.attempt === 10),
      true,
    );

    // L-134 substantive_cap (12): first hit escalates to slow (L-113); next failure after slow halts with substantive_cap!
    const sub12 = mkSubstantiveComments(FSM_THRESHOLDS.maxSubstantiveFailures, 3);
    const subSlow = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: sub12 }), {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      subSlow.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow'),
      true,
    );

    const subAfterSlow = [
      ...sub12,
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 13,
          model_tier: 'slow',
          idempotency_key: 'worker:101:13',
        },
        T0 - 30_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: 13,
          stage: 'judge',
          signature: '0000000000000099',
          idempotency_key: 'worker:101:13',
        },
        T0 - 10_000,
      ),
    ];
    const subHalt = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: subAfterSlow }), {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0,
    });
    assertFullHaltEffects(subHalt, 'substantive_cap');

    // 4 identical failures -> slow -> identical_failure halt
    const identicalComments = [];
    for (let i = 1; i <= FSM_THRESHOLDS.maxIdenticalFailures; i++) {
      identicalComments.push(
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: i,
            model_tier: 'primary',
            idempotency_key: `worker:101:${i}`,
          },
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
    assert.equal(
      reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: identicalComments }), {
        trigger: 'worker.failed',
        killSwitch: false,
        nowMs: T0,
      }).effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow'),
      true,
    );
    const idHalt = reconcileIssue(
      makeSnap({
        projectStatus: 'In progress',
        comments: [
          ...identicalComments,
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: 5,
              model_tier: 'slow',
              idempotency_key: 'worker:101:5',
            },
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
        ],
      }),
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assertFullHaltEffects(idHalt, 'identical_failure');

    // Infra backoff (<60s -> Ready with 0 dispatches; >=60s -> dispatches; distinct sig resets streak; 8x identical -> infra_loop)
    const singleInfra = [
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 1,
          model_tier: 'primary',
          idempotency_key: 'worker:101:1',
        },
        T0 - 40_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: 1,
          stage: 'infra',
          signature: '9999888877776666',
          idempotency_key: 'worker:101:1',
        },
        T0 - 20_000,
      ),
    ];
    const infraWait = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: singleInfra }), {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      parseIssueTimeline(singleInfra, [], T0).substantiveFailures,
      0,
      'ADR-006: stage=infra MUST NOT increment substantiveFailures',
    );
    assert.equal(infraWait.desiredStatus, 'Ready');
    assert.equal(infraWait.reason, 'infra-backoff');
    assert.equal(
      infraWait.effects.some((e) => e.kind === 'dispatch-worker' || e.kind === 'dispatch-pm'),
      false,
    );

    // ADR-006: 3 consecutive stage=infra failures keep substantiveFailures=0 and NEVER trigger pm decompose!
    const threeInfraComments = [1, 2, 3].flatMap((i) => [
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: i,
          model_tier: 'primary',
          idempotency_key: `worker:101:${i}`,
        },
        T0 - (20 - i) * 60_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: i,
          stage: 'infra',
          signature: `infra-sig-${i}`,
          idempotency_key: `worker:101:${i}`,
        },
        T0 - (20 - i) * 60_000 + 5_000,
      ),
    ]);
    assert.equal(
      parseIssueTimeline(threeInfraComments, [], T0).substantiveFailures,
      0,
      'ADR-006: 3 stage=infra failures must leave substantiveFailures === 0',
    );
    const threeInfraRes = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: threeInfraComments }), {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      threeInfraRes.effects.some((e) => e.kind === 'dispatch-pm' && e.mode === 'decompose'),
      false,
      'ADR-006: stage=infra failures must NEVER trigger pm decompose at cadence 3',
    );
    assert.equal(
      threeInfraRes.effects.some((e) => e.kind === 'dispatch-worker' && e.attempt === 4),
      true,
    );

    const infraReady = reconcileIssue(makeSnap({ projectStatus: 'Ready', comments: singleInfra }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0 - 20_000 + FSM_THRESHOLDS.infraRetryBackoffMs,
    });
    assert.equal(
      infraReady.effects.some((e) => e.kind === 'dispatch-worker' && e.attempt === 2),
      true,
    );

    // Distinct infra signature resets consecutive infra streak (7x sig A + 1x sig B does NOT halt!)
    const mixedInfraComments = [];
    for (let i = 1; i <= FSM_THRESHOLDS.maxIdenticalInfraFailures; i++) {
      mixedInfraComments.push(
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: i,
            model_tier: 'primary',
            idempotency_key: `worker:101:${i}`,
          },
          T0 - (30 - i) * 60_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 101,
            attempt: i,
            stage: 'infra',
            signature: i < FSM_THRESHOLDS.maxIdenticalInfraFailures ? '9999888877776666' : '1111222233334444',
            idempotency_key: `worker:101:${i}`,
          },
          T0 - (30 - i) * 60_000 + 5_000,
        ),
      );
    }
    const mixedRes = reconcileIssue(makeSnap({ comments: mixedInfraComments }), {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      parseIssueTimeline(mixedInfraComments, [], T0).substantiveFailures,
      0,
      'ADR-006: mixed stage=infra timeline must keep substantiveFailures === 0',
    );
    assert.equal(mixedRes.haltedReason, undefined);
    assert.equal(
      mixedRes.effects.some((e) => e.kind === 'dispatch-pm'),
      false,
      'ADR-006: mixed stage=infra failures must never trigger pm decompose',
    );
    assert.equal(
      mixedRes.effects.some((e) => e.kind === 'dispatch-worker'),
      true,
    );

    // Stale >180m lease expiry resets consecutive infra failure streak:
    // 7x identical infra -> attempt 8 stale >180m (lease expiry) -> attempt 9 infra x1 (same sig) MUST NOT halt!
    const infra7PlusStale = [];
    for (let i = 1; i <= 7; i++) {
      infra7PlusStale.push(
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: i,
            model_tier: 'primary',
            idempotency_key: `worker:101:${i}`,
          },
          T0 - (300 - i * 5) * 60_000,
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
          T0 - (300 - i * 5) * 60_000 + 5_000,
        ),
      );
    }
    infra7PlusStale.push(
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 8,
          model_tier: 'primary',
          idempotency_key: 'worker:101:8',
        },
        T0 - FSM_THRESHOLDS.staleRecoveryMs - 1_000,
      ),
    );
    const tlAtStale = parseIssueTimeline(infra7PlusStale, [], T0);
    assert.equal(tlAtStale.staleWorkerDispatch, true);
    assert.equal(tlAtStale.consecutiveInfraFailures, 0, 'lease expiry must reset consecutiveInfraFailures to 0');
    assert.equal(tlAtStale.lastInfraSignature, null, 'lease expiry must reset lastInfraSignature to null');
    const staleLaunchRes = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: infra7PlusStale }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(staleLaunchRes.haltedReason, undefined);
    assert.equal(
      staleLaunchRes.effects.some(
        (e) => e.kind === 'dispatch-worker' && e.attempt === 9 && e.reason === 'stale-recovery',
      ),
      true,
    );
    const afterStaleInfra1 = [
      ...infra7PlusStale,
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 9,
          model_tier: 'primary',
          reason: 'stale-recovery',
          idempotency_key: 'worker:101:9',
        },
        T0,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: 9,
          stage: 'infra',
          signature: '9999888877776666',
          idempotency_key: 'worker:101:9',
        },
        T0 + 10_000,
      ),
    ];
    const tlAfterStaleInfra1 = parseIssueTimeline(afterStaleInfra1, [], T0 + 30_000);
    assert.equal(
      tlAfterStaleInfra1.consecutiveInfraFailures,
      1,
      '7x infra + lease expiry + 1x infra must count as streak 1 (not 8)',
    );
    assert.equal(tlAfterStaleInfra1.lastInfraSignature, '9999888877776666');
    const afterStaleRes = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: afterStaleInfra1 }), {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0 + 30_000,
    });
    assert.equal(afterStaleRes.haltedReason, undefined, '7x infra + lease expiry + 1x infra MUST NOT halt infra_loop');
    assert.equal(afterStaleRes.desiredStatus, 'Ready');
    assert.equal(afterStaleRes.reason, 'infra-backoff');

    // Matching-attempt stage=infra failure while PR is already In review moves to Ready with infra-backoff
    // (<60s -> Ready + 0 dispatches; >=60s -> cron retries cleanly).
    const inReviewInfraComments = [
      dispatchComment(
        { target: 'worker', issue: 101, attempt: 1, model_tier: 'primary', idempotency_key: 'worker:101:1' },
        T0 - 600_000,
      ),
      reportComment(
        { event: 'worker.pr_opened', issue: 101, attempt: 1, pr: 501, idempotency_key: 'worker:101:1' },
        T0 - 540_000,
      ),
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 2,
          model_tier: 'primary',
          reason: 'retry',
          idempotency_key: 'worker:101:2',
        },
        T0 - 40_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: 2,
          stage: 'infra',
          signature: '7777666655554444',
          idempotency_key: 'worker:101:2',
        },
        T0 - 20_000,
      ),
    ];
    const inReviewInfraWait = reconcileIssue(
      makeSnap({ projectStatus: 'In review', openPr: makePr(), comments: inReviewInfraComments }),
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(inReviewInfraWait.desiredStatus, 'Ready');
    assert.equal(inReviewInfraWait.reason, 'infra-backoff');
    assert.deepEqual(
      inReviewInfraWait.effects.map((e) => `${e.kind}:${e.status ?? ''}`),
      ['set-project-status:Ready'],
      'matching-attempt stage=infra on an open PR in In review must move to Ready with 0 worker dispatches during backoff',
    );
    const inReviewInfraResume = reconcileIssue(
      makeSnap({ projectStatus: 'Ready', openPr: makePr(), comments: inReviewInfraComments }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 - 20_000 + FSM_THRESHOLDS.infraRetryBackoffMs },
    );
    assert.equal(
      inReviewInfraResume.effects.some((e) => e.kind === 'dispatch-worker' && e.attempt === 3),
      true,
      'once infra backoff elapses on open PR, subsequent cron tick must retry the infra-failed worker',
    );

    // Per-step infra_loop boundary (2..7 consecutive identical stage=infra failures MUST stay Ready
    // with infra-backoff, substantiveFailures=0, and ZERO needs-owner; only the 8th halts infra_loop!).
    for (let count = 2; count < FSM_THRESHOLDS.maxIdenticalInfraFailures; count++) {
      const stepComments = [];
      for (let i = 1; i <= count; i++) {
        stepComments.push(
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: i,
              model_tier: 'primary',
              idempotency_key: `worker:101:${i}`,
            },
            T0 - (count - i) * 60_000 - 35_000,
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
            T0 - (count - i) * 60_000 - 20_000,
          ),
        );
      }
      const stepTl = parseIssueTimeline(stepComments, [], T0);
      assert.equal(stepTl.consecutiveInfraFailures, count, `expected consecutiveInfraFailures === ${count}`);
      assert.equal(stepTl.substantiveFailures, 0, `stage=infra x${count} must keep substantiveFailures === 0`);
      const stepRes = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: stepComments }), {
        trigger: 'worker.failed',
        killSwitch: false,
        nowMs: T0,
      });
      assert.equal(stepRes.haltedReason, undefined, `stage=infra x${count} MUST NOT halt early`);
      assert.equal(stepRes.desiredStatus, 'Ready');
      assert.equal(stepRes.reason, 'infra-backoff');
      assert.equal(
        stepRes.effects.some((e) => e.kind === 'add-label' && e.label === BRIDGE_CONFIG.needsOwnerLabel),
        false,
        `stage=infra x${count} MUST NOT add needs-owner`,
      );
    }

    const infraLoopComments = [];
    for (let i = 1; i <= FSM_THRESHOLDS.maxIdenticalInfraFailures; i++) {
      infraLoopComments.push(
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: i,
            model_tier: 'primary',
            idempotency_key: `worker:101:${i}`,
          },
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
    const infraLoopHalt = reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: infraLoopComments }), {
      trigger: 'worker.failed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      parseIssueTimeline(infraLoopComments, [], T0).substantiveFailures,
      0,
      'ADR-006: 8 identical stage=infra failures still keep substantiveFailures === 0',
    );
    assertFullHaltEffects(infraLoopHalt, 'infra_loop');

    // Infra defense-in-depth #1: after infra_loop halt + trusted @oc-bridge reset comment,
    // the next stage='infra' failure does NOT re-halt (enters infra-backoff and retries after 60s!).
    const postResetInfraComments = [
      ...infraLoopComments,
      {
        authorLogin: BOT_LOGINS.bridge,
        body: `${BRIDGE_CONFIG.haltMarkerPrefix}${JSON.stringify({ reason: 'infra_loop', attempt: 8 })} -->\nHalted`,
        createdAtMs: T0 - 15 * 60_000,
      },
      { authorLogin: 'pycabbage', body: '@oc-bridge reset', createdAtMs: T0 - 10 * 60_000 },
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 9,
          model_tier: 'primary',
          reason: 'operator-reset',
          idempotency_key: 'worker:101:9',
        },
        T0 - 5 * 60_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: 9,
          stage: 'infra',
          signature: '9999888877776666',
          idempotency_key: 'worker:101:9',
        },
        T0 - 20_000,
      ),
    ];
    const postResetInfraWait = reconcileIssue(
      makeSnap({ projectStatus: 'In progress', comments: postResetInfraComments }),
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(postResetInfraWait.haltedReason, undefined, 'post-reset infra failure must NOT re-halt infra_loop');
    assert.equal(postResetInfraWait.desiredStatus, 'Ready');
    assert.equal(postResetInfraWait.reason, 'infra-backoff');
    const postResetInfraRetry = reconcileIssue(makeSnap({ projectStatus: 'Ready', comments: postResetInfraComments }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0 - 20_000 + FSM_THRESHOLDS.infraRetryBackoffMs,
    });
    assert.equal(
      postResetInfraRetry.effects.some((e) => e.kind === 'dispatch-worker' && e.attempt === 10),
      true,
    );

    // Infra defense-in-depth #2: opening a PR (worker.pr_opened) resets the consecutive infra streak!
    // 7x identical infra + worker.pr_opened + 1x same infra MUST NOT halt infra_loop.
    const prResetsInfraComments = [];
    for (let i = 1; i <= FSM_THRESHOLDS.maxIdenticalInfraFailures - 1; i++) {
      prResetsInfraComments.push(
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: i,
            model_tier: 'primary',
            idempotency_key: `worker:101:${i}`,
          },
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
    prResetsInfraComments.push(
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 8,
          model_tier: 'primary',
          idempotency_key: 'worker:101:8',
        },
        T0 - 15 * 60_000,
      ),
      reportComment(
        {
          event: 'worker.pr_opened',
          issue: 101,
          attempt: 8,
          pr: 501,
          idempotency_key: 'worker:101:8',
        },
        T0 - 14 * 60_000,
      ),
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 9,
          model_tier: 'primary',
          idempotency_key: 'worker:101:9',
        },
        T0 - 10 * 60_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: 9,
          stage: 'infra',
          signature: '9999888877776666',
          idempotency_key: 'worker:101:9',
        },
        T0 - 9 * 60_000,
      ),
    );
    const prResetInfraRes = reconcileIssue(
      makeSnap({ projectStatus: 'In progress', comments: prResetsInfraComments }),
      {
        trigger: 'worker.failed',
        killSwitch: false,
        nowMs: T0,
      },
    );
    assert.equal(
      parseIssueTimeline(prResetsInfraComments, [], T0).substantiveFailures,
      0,
      'ADR-006: infra failures around worker.pr_opened must keep substantiveFailures === 0',
    );
    assert.equal(prResetInfraRes.haltedReason, undefined, 'worker.pr_opened must reset consecutive infra streak');
    assert.equal(
      prResetInfraRes.effects.some((e) => e.kind === 'dispatch-pm'),
      false,
    );
    assert.equal(
      prResetInfraRes.effects.some((e) => e.kind === 'dispatch-worker' && e.attempt === 10),
      true,
    );

    // Bug B defense-in-depth #3: matching-attempt worker.failed (3rd substantive failure) while PR #501
    // is already open moves back to In progress and dispatches pm (mode='decompose'), while a STALE
    // worker.failed from an older attempt after worker.pr_opened stays cleanly in In review with 0 dispatches!
    const failedOnOpenPrComments = [1, 2, 3].flatMap((a) => [
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: a,
          model_tier: 'primary',
          idempotency_key: `worker:101:${a}`,
        },
        T0 - (20 - a) * 60_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: a,
          stage: 'judge',
          signature: `open-pr-fail-${a}`,
          idempotency_key: `worker:101:${a}`,
        },
        T0 - (20 - a) * 60_000 + 5_000,
      ),
    ]);
    const decomposeOnOpenPr = reconcileIssue(
      makeSnap({ projectStatus: 'In review', openPr: makePr(), comments: failedOnOpenPrComments }),
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(decomposeOnOpenPr.desiredStatus, 'In progress');
    assert.equal(decomposeOnOpenPr.reason, 'dispatch-pm-decompose');
    assert.equal(
      decomposeOnOpenPr.effects.some((e) => e.kind === 'dispatch-pm' && e.mode === 'decompose'),
      true,
      '3rd matching-attempt worker.failed with open PR must dispatch pm decompose',
    );

    const staleFailedAfterPrOpened = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        openPr: makePr({
          checkRuns: [
            {
              id: 1,
              name: BRIDGE_CONFIG.llmReviewCheckName,
              status: 'in_progress',
              conclusion: null,
            },
          ],
        }),
        comments: [
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: 1,
              model_tier: 'primary',
              idempotency_key: 'worker:101:1',
            },
            T0 - 20 * 60_000,
          ),
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: 2,
              model_tier: 'primary',
              idempotency_key: 'worker:101:2',
            },
            T0 - 10 * 60_000,
          ),
          reportComment(
            {
              event: 'worker.pr_opened',
              issue: 101,
              attempt: 2,
              pr: 501,
              idempotency_key: 'worker:101:2',
            },
            T0 - 5 * 60_000,
          ),
          reportComment(
            {
              event: 'worker.failed',
              issue: 101,
              attempt: 1,
              stage: 'judge',
              signature: 'stale-attempt-1',
              idempotency_key: 'worker:101:1',
            },
            T0 - 1_000,
          ),
        ],
      }),
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(staleFailedAfterPrOpened.desiredStatus, 'In review');
    assert.deepEqual(
      staleFailedAfterPrOpened.effects,
      [],
      'stale older-attempt worker.failed after worker.pr_opened must not dispatch a bogus retry',
    );
  });

  it('enforces L-119 kill-switch PR deferral, MQ dequeue cap (maxMqRecheckPerSha=1 -> merge-conflict), MQ protection, CR pingpong (10), and review ensure', () => {
    const greenPr = makePr({
      reviews: [
        {
          authorLogin: BOT_LOGINS.review,
          state: 'APPROVED',
          commitOid: SHA(1),
          submittedAtMs: T0 - 30_000,
        },
      ],
      checkRuns: [
        {
          id: 1,
          name: BRIDGE_CONFIG.requiredTier0CheckName,
          status: 'completed',
          conclusion: 'success',
        },
      ],
    });

    // L-119: killSwitch ON suppresses dispatch across review.approved, check_suite, and pr.dequeued;
    // once killSwitch flips OFF, stateless cron/reconcile immediately dispatches auto-merge!
    for (const trig of ['review.approved', 'check_suite', 'pr.dequeued']) {
      const paused = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: greenPr }), {
        trigger: trig,
        killSwitch: true,
        nowMs: T0,
      });
      assert.equal(paused.desiredStatus, 'In review');
      assert.equal(
        paused.effects.some((e) => e.kind === 'dispatch-review' || e.kind === 'dispatch-worker'),
        false,
      );
    }
    const resumed = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: greenPr }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0 + 120_000,
    });
    assert.equal(
      resumed.effects.some((e) => e.kind === 'dispatch-review' && e.mode === 'auto-merge'),
      true,
    );

    // L-119 stateless kill-switch / PR-update drain: even if PR already had 4 prior auto-merge
    // dispatches (at maxAutoMergeRechecksPerSha) before MQ entry, an update/dequeue advancing
    // pr.updatedAtMs > lastAutoMergeAt triggers a single `updated-recheck` on the first cron tick
    // (never looping, and strictly NOT consuming the real `pr.dequeued` per-SHA `dequeuedRecheckCount`!).
    const prior4AutoMerges = Array.from({ length: FSM_THRESHOLDS.maxAutoMergeRechecksPerSha }, (_, i) =>
      dispatchComment(
        {
          target: 'review-recheck',
          pr: 501,
          head_sha: SHA(1),
          mode: 'auto-merge',
          idempotency_key: `review:recheck:501:${SHA(1)}:${i + 1}`,
        },
        T0 - 600_000 + i * 60_000,
      ),
    );
    const dequeuedDuringKsPr = makePr({
      ...greenPr,
      updatedAtMs: T0 - 60_000, // updated AFTER last auto-merge dispatch (T0 - 420_000)!
      comments: prior4AutoMerges,
    });
    const ksDeqHeld = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: dequeuedDuringKsPr }), {
      trigger: 'pr.dequeued',
      killSwitch: true,
      nowMs: T0 - 60_000,
    });
    assert.equal(ksDeqHeld.desiredStatus, 'In review');
    assert.deepEqual(ksDeqHeld.effects, []);

    const ksDeqDrained = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: dequeuedDuringKsPr }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(ksDeqDrained.reason, 'dispatch-auto-merge-updated');
    assert.equal(
      ksDeqDrained.effects.some(
        (e) =>
          e.kind === 'dispatch-review' &&
          e.mode === 'auto-merge' &&
          e.reason === 'updated-recheck' &&
          e.idempotencyKey === `review:recheck:upd:501:${SHA(1)}`,
      ),
      true,
      'L-119: first cron tick after kill-switch OFF must immediately drain with updated-recheck',
    );
    // Next tick after updated-recheck comment posted -> 0 dispatches (no loop!)
    const afterDrainPr = makePr({
      ...dequeuedDuringKsPr,
      comments: [
        ...prior4AutoMerges,
        dispatchComment(
          {
            target: 'review-recheck',
            pr: 501,
            head_sha: SHA(1),
            mode: 'auto-merge',
            reason: 'updated-recheck',
            idempotency_key: `review:recheck:upd:501:${SHA(1)}`,
          },
          T0,
        ),
      ],
    });
    assert.deepEqual(
      reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: afterDrainPr }), {
        trigger: 'cron',
        killSwitch: false,
        nowMs: T0 + 360_000,
      }).effects,
      [],
    );
    // Real pr.dequeued AFTER a cron updated-recheck drain on the SAME SHA must STILL have its
    // full maxMqRecheckPerSha=1 budget intact (dispatches dequeued-recheck, NOT bogus merge-conflict)!
    const realDeqAfterDrain = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: afterDrainPr }), {
      trigger: 'pr.dequeued',
      killSwitch: false,
      nowMs: T0 + 360_000,
    });
    assert.equal(realDeqAfterDrain.reason, 'dispatch-auto-merge-dequeued');
    assert.equal(realDeqAfterDrain.desiredStatus, 'In review');
    assert.equal(
      realDeqAfterDrain.effects.some(
        (e) => e.kind === 'dispatch-review' && e.mode === 'auto-merge' && e.reason === 'dequeued-recheck',
      ),
      true,
      'cron updated-recheck drain MUST NOT consume the real pr.dequeued per-SHA recheck budget',
    );
    assert.equal(
      realDeqAfterDrain.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    // L-126 MQ dequeue recheck cap: 1st clean dequeue dispatches review-recheck (auto-merge);
    // 2nd dequeue on SAME SHA escalates to merge-conflict worker!
    const deq1 = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: greenPr }), {
      trigger: 'pr.dequeued',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      deq1.effects.some((e) => e.kind === 'dispatch-review' && e.mode === 'auto-merge'),
      true,
    );

    const deq2Pr = makePr({
      ...greenPr,
      comments: [
        dispatchComment(
          {
            target: 'review-recheck',
            pr: 501,
            head_sha: SHA(1),
            mode: 'auto-merge',
            reason: 'dequeued-recheck',
            idempotency_key: `review:recheck:deq:501:${SHA(1)}:1`,
          },
          T0 - FSM_THRESHOLDS.autoMergeRecheckCooldownMs - 5_000,
        ),
      ],
    });
    const deq2 = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: deq2Pr }), {
      trigger: 'pr.dequeued',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(deq2.desiredStatus, 'In progress');
    assert.equal(
      deq2.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'merge-conflict'),
      true,
    );

    // Non-MQ CONFLICTING open agent PR & failing required check each move to In progress and dispatch fix worker!
    const conflictRes = reconcileIssue(
      makeSnap({ projectStatus: 'In review', openPr: makePr({ mergeable: 'CONFLICTING' }) }),
      { trigger: 'pr.conflict', killSwitch: false, nowMs: T0 },
    );
    assert.equal(conflictRes.desiredStatus, 'In progress');
    assert.equal(
      conflictRes.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'merge-conflict'),
      true,
    );

    const failingCheckRes = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        openPr: makePr({
          checkRuns: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        }),
      }),
      { trigger: 'check_suite', killSwitch: false, nowMs: T0 },
    );
    assert.equal(failingCheckRes.desiredStatus, 'In progress');
    assert.equal(
      failingCheckRes.effects.some((e) => e.kind === 'dispatch-worker' && e.reason.startsWith('ci-failure:')),
      true,
    );

    // Non-oc-pm CHANGES_REQUESTED reviews MUST be ignored (neither slow escalation, cr_pingpong, nor fix dispatch)
    const nonOcPmCrPr = makePr({
      headSha: SHA(10),
      checkRuns: [{ id: 1, name: BRIDGE_CONFIG.llmReviewCheckName, status: 'in_progress', conclusion: null }],
      reviews: Array.from({ length: 10 }, (_, idx) => ({
        authorLogin: 'random-reviewer',
        state: 'CHANGES_REQUESTED',
        commitOid: SHA(idx + 1),
        submittedAtMs: T0 - (10 - idx) * 60_000,
      })),
    });
    const nonOcPmRes = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: nonOcPmCrPr }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(nonOcPmRes.desiredStatus, 'In review');
    assert.equal(nonOcPmRes.haltedReason, undefined);
    assert.equal(
      nonOcPmRes.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    // PR in Merge Queue -> ALWAYS In review, zero worker dispatches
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

    // ADR-006: pr.dequeued with dirty=true (mergeable='CONFLICTING') MUST relaunch a merge-conflict worker
    // immediately (even when oc-pm APPROVED + checks green + 0 prior dequeued rechecks!).
    const dirtyDeqPr = makePr({
      headSha: SHA(11),
      mergeable: 'CONFLICTING',
      reviews: [{ authorLogin: BOT_LOGINS.review, state: 'APPROVED', commitOid: SHA(11), submittedAtMs: T0 - 120_000 }],
      checkRuns: [{ id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' }],
    });
    const dirtyDeqRes = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: dirtyDeqPr }), {
      trigger: 'pr.dequeued',
      dequeueReason: 'MERGE_CONFLICT',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(dirtyDeqRes.desiredStatus, 'In progress');
    const dirtyDeqWorker = dirtyDeqRes.effects.find((e) => e.kind === 'dispatch-worker');
    assert.ok(dirtyDeqWorker, 'pr.dequeued with CONFLICTING PR must dispatch merge-conflict worker');
    assert.equal(dirtyDeqWorker.reason, 'merge-conflict');
    assert.equal(
      dirtyDeqRes.effects.some((e) => e.kind === 'dispatch-review'),
      false,
      'CONFLICTING pr.dequeued must not emit dequeued-recheck review dispatch',
    );

    // pr.enqueued guard set: In progress -> In review, idempotent in In review, Done/Halted/no-PR/untrusted/non-Task no-ops,
    // plus issue.typed on a non-Task active issue MUST NOT downgrade In progress!
    const enqFromRunning = reconcileIssue(
      makeSnap({ projectStatus: 'In progress', openPr: makePr({ inMergeQueue: true }) }),
      { trigger: 'pr.enqueued', killSwitch: false, nowMs: T0 },
    );
    assert.equal(enqFromRunning.desiredStatus, 'In review');
    assert.deepEqual(
      enqFromRunning.effects.map((e) => `${e.kind}:${e.status ?? ''}`),
      ['set-project-status:In review'],
    );
    const enqIdempotent = reconcileIssue(
      makeSnap({ projectStatus: 'In review', openPr: makePr({ inMergeQueue: true }) }),
      { trigger: 'pr.enqueued', killSwitch: false, nowMs: T0 },
    );
    assert.equal(enqIdempotent.desiredStatus, 'In review');
    assert.deepEqual(enqIdempotent.effects, [], 'pr.enqueued when already In review must be idempotent (0 effects)');

    for (const [label, snapOverrides] of [
      [
        'Done',
        {
          state: 'CLOSED',
          stateReason: 'completed',
          projectStatus: 'Done',
          openPr: null,
          comments: [
            dispatchComment(
              { target: 'pm', issue: 101, mode: 'replenish', idempotency_key: 'pm:replenish:101' },
              T0 - 60_000,
            ),
          ],
        },
      ],
      ['Halted (no PR)', { projectStatus: 'Backlog', hasNeedsOwnerLabel: true, openPr: null }],
      [
        'Halted (with queued PR)',
        { projectStatus: 'Backlog', hasNeedsOwnerLabel: true, openPr: makePr({ inMergeQueue: true }) },
      ],
      ['unseeded / no live PR', { projectStatus: 'Ready', openPr: null }],
      [
        'untrusted author',
        { authorTrusted: false, projectStatus: 'In progress', openPr: makePr({ inMergeQueue: true }) },
      ],
      ['non-Task issue', { isTask: false, projectStatus: 'In progress', openPr: makePr({ inMergeQueue: true }) }],
    ]) {
      const guarded = reconcileIssue(makeSnap(snapOverrides), {
        trigger: 'pr.enqueued',
        killSwitch: false,
        nowMs: T0,
      });
      assert.deepEqual(guarded.effects, [], `pr.enqueued on ${label} must be a strict no-op (0 effects)`);
    }

    const typedNonTaskActive = reconcileIssue(makeSnap({ isTask: false, projectStatus: 'In progress', openPr: null }), {
      trigger: 'issue.typed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(typedNonTaskActive.desiredStatus, null);
    assert.equal(typedNonTaskActive.reason, 'not-trusted-task');
    assert.equal(
      typedNonTaskActive.effects.length,
      0,
      'issue.typed on a non-Task active issue must never downgrade Project Status',
    );

    // Reopen-with-blockers cycle reset: reopening a Done Task that still has open blockers MUST
    // post the reset marker before returning Backlog so when the blocker later closes (blocker.closed),
    // prior slowUsed / substantiveFailures / CR history is cleared and a fresh primary cycle starts!
    const priorExhaustedHistory = [
      ...Array.from({ length: 12 }, (_, idx) => [
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: idx + 1,
            model_tier: 'primary',
            idempotency_key: `worker:101:${idx + 1}`,
          },
          T0 - (30 - idx) * 60_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 101,
            attempt: idx + 1,
            stage: 'judge',
            signature: `sig-${idx + 1}`,
            idempotency_key: `worker:101:${idx + 1}`,
          },
          T0 - (30 - idx) * 60_000 + 5_000,
        ),
      ]).flat(),
      dispatchComment(
        { target: 'worker', issue: 101, attempt: 13, model_tier: 'slow', idempotency_key: 'worker:101:13' },
        T0 - 600_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: 13,
          stage: 'judge',
          signature: 'abcd1234abcd1234',
          idempotency_key: 'worker:101:13',
        },
        T0 - 540_000,
      ),
    ];
    const reopenedBlocked = reconcileIssue(
      makeSnap({ projectStatus: 'Done', openBlockedBy: [50], comments: priorExhaustedHistory }),
      { trigger: 'issue.reopened', killSwitch: false, nowMs: T0 - 60_000 },
    );
    assert.equal(reopenedBlocked.desiredStatus, 'Backlog');
    assert.equal(reopenedBlocked.reason, 'reopened-blocked');
    const resetMarkerPost = reopenedBlocked.effects.find(
      (e) => e.kind === 'post-comment' && e.body.includes(`${BRIDGE_CONFIG.resetMarkerPrefix}reason="reopened"`),
    );
    assert.ok(resetMarkerPost, 'issue.reopened with open blockers must post reset marker before returning Backlog');
    assert.equal(
      reopenedBlocked.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
      'reopened Task with open blockers must not dispatch worker yet',
    );
    const commentsAfterBlockedReopen = [
      ...priorExhaustedHistory,
      { authorLogin: BOT_LOGINS.bridge, body: resetMarkerPost.body, createdAtMs: T0 - 60_000 },
    ];
    const tlAfterBlockedReopen = parseIssueTimeline(commentsAfterBlockedReopen, [], T0);
    assert.equal(tlAfterBlockedReopen.slowUsed, false, 'reopen reset marker must clear prior slowUsed');
    assert.equal(
      tlAfterBlockedReopen.substantiveFailures,
      0,
      'reopen reset marker must clear prior substantiveFailures',
    );
    const unblockedAfterReopen = reconcileIssue(
      makeSnap({ projectStatus: 'Backlog', openBlockedBy: [], comments: commentsAfterBlockedReopen }),
      { trigger: 'blocker.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(unblockedAfterReopen.desiredStatus, 'In progress');
    assert.equal(unblockedAfterReopen.haltedReason, undefined);
    assert.equal(
      unblockedAfterReopen.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'primary'),
      true,
      'unblocking a reopened Task must start a clean primary cycle without carrying over old cap/slow state',
    );

    // PR-backed decomposition completion: when worker.failed on an open agent PR dispatches pm:decompose,
    // pm.done (no prereqs) MUST relaunch with reason 'pm-noop-retry' and pm.failed MUST relaunch with
    // 'pm-failed-retry' (both on webhook and on cron resume), while pm.done with prereqs does NOT relaunch!
    const prDecomposeBaseComments = [
      dispatchComment(
        { target: 'worker', issue: 101, attempt: 1, model_tier: 'primary', idempotency_key: 'worker:101:1' },
        T0 - 600_000,
      ),
      reportComment(
        { event: 'worker.pr_opened', issue: 101, attempt: 1, pr: 501, idempotency_key: 'worker:101:1' },
        T0 - 540_000,
      ),
      dispatchComment(
        { target: 'pm', issue: 101, mode: 'decompose', idempotency_key: 'pm:decompose:101:3:1' },
        T0 - 300_000,
      ),
    ];
    const prDecomposeNoopComments = [
      ...prDecomposeBaseComments,
      reportComment(
        { event: 'pm.done', issue: 101, prereqs: [], idempotency_key: 'pm:decompose:101:3:1', run_id: 701 },
        T0 - 10_000,
      ),
    ];
    for (const trig of ['pm.done', 'cron']) {
      const prPmNoop = reconcileIssue(
        makeSnap({ projectStatus: 'In progress', openPr: makePr(), comments: prDecomposeNoopComments }),
        { trigger: trig, killSwitch: false, nowMs: T0 },
      );
      assert.equal(prPmNoop.desiredStatus, 'In progress');
      const retryFx = prPmNoop.effects.find((e) => e.kind === 'dispatch-worker');
      assert.ok(retryFx, `PR-backed pm.done (no prereqs) via ${trig} must relaunch worker`);
      assert.equal(retryFx.reason, 'pm-noop-retry');
    }

    const prDecomposeFailComments = [
      ...prDecomposeBaseComments,
      reportComment(
        {
          event: 'pm.failed',
          issue: 101,
          signature: 'pm-timeout',
          idempotency_key: 'pm:decompose:101:3:1',
          run_id: 702,
        },
        T0 - 10_000,
      ),
    ];
    const prPmFail = reconcileIssue(
      makeSnap({ projectStatus: 'In progress', openPr: makePr(), comments: prDecomposeFailComments }),
      { trigger: 'pm.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(prPmFail.desiredStatus, 'In progress');
    const pmFailRetryFx = prPmFail.effects.find((e) => e.kind === 'dispatch-worker');
    assert.ok(pmFailRetryFx, 'PR-backed pm.failed must relaunch worker');
    assert.equal(pmFailRetryFx.reason, 'pm-failed-retry');

    // Once retry worker launches and reports pr_opened, cron emits 0 duplicate launches;
    // and pm.done WITH prereqs clears lastPmDecomposeReportEvent (never relaunches worker!).
    const prPmWithPrereqsComments = [
      ...prDecomposeBaseComments,
      reportComment(
        { event: 'pm.done', issue: 101, prereqs: [200], idempotency_key: 'pm:decompose:101:3:1', run_id: 703 },
        T0 - 10_000,
      ),
    ];
    const prPmWithPrereqs = reconcileIssue(
      makeSnap({ projectStatus: 'In progress', openPr: makePr(), comments: prPmWithPrereqsComments }),
      { trigger: 'pm.done', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      prPmWithPrereqs.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
      'PR-backed pm.done with prereqs must NOT relaunch worker immediately',
    );

    // 10 distinct CHANGES_REQUESTED SHAs -> slow -> cr_pingpong halt
    const crPr = makePr({
      headSha: SHA(10),
      reviews: Array.from({ length: 10 }, (_, idx) => ({
        authorLogin: BOT_LOGINS.review,
        state: 'CHANGES_REQUESTED',
        commitOid: SHA(idx + 1),
        submittedAtMs: T0 - (10 - idx) * 60_000,
      })),
    });
    assert.equal(
      reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: crPr }), {
        trigger: 'review.changes_requested',
        killSwitch: false,
        nowMs: T0,
      }).effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow'),
      true,
    );
    const crHalt = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        openPr: crPr,
        comments: [
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: 1,
              model_tier: 'slow',
              idempotency_key: 'worker:101:1',
            },
            T0 - 90_000,
          ),
          reportComment(
            {
              event: 'worker.pr_opened',
              issue: 101,
              attempt: 1,
              pr: 501,
              idempotency_key: 'worker:101:1',
            },
            T0 - 70_000,
          ),
        ],
      }),
      { trigger: 'review.changes_requested', killSwitch: false, nowMs: T0 },
    );
    assertFullHaltEffects(crHalt, 'cr_pingpong');

    // Per base state-machine.ts (activePrNumber !== null) & docs/HARNESS_V3.md §2 (`no PR` guard):
    // operator.reset & project.moved_to_ready ALWAYS no-op while an open PR exists (both halted and
    // non-halted open PRs); once the PR is closed (openPr: null), BOTH clear needs-owner and launch primary!
    const crHaltedWithOpenPrSnap = makeSnap({
      projectStatus: 'Backlog',
      hasNeedsOwnerLabel: true,
      openPr: crPr,
      comments: [
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: 1,
            model_tier: 'slow',
            idempotency_key: 'worker:101:1',
          },
          T0 - 90_000,
        ),
        reportComment(
          {
            event: 'worker.pr_opened',
            issue: 101,
            attempt: 1,
            pr: 501,
            idempotency_key: 'worker:101:1',
          },
          T0 - 70_000,
        ),
        {
          authorLogin: BOT_LOGINS.bridge,
          body: `${BRIDGE_CONFIG.haltMarkerPrefix}${JSON.stringify({ reason: 'cr_pingpong', attempt: 1 })} -->\nHalted`,
          createdAtMs: T0 - 50_000,
        },
      ],
    });
    for (const trig of ['operator.reset', 'project.moved_to_ready']) {
      const blockedByOpenPr = reconcileIssue(crHaltedWithOpenPrSnap, {
        trigger: trig,
        senderTrusted: true,
        killSwitch: false,
        nowMs: T0,
      });
      assert.equal(blockedByOpenPr.desiredStatus, 'Backlog');
      assert.equal(
        blockedByOpenPr.effects.some((e) => e.kind === 'dispatch-worker'),
        false,
        `${trig} must obey no-PR guard when halted issue still has an open PR`,
      );
    }

    const crHaltedClosedPrSnap = { ...crHaltedWithOpenPrSnap, openPr: null };
    for (const [trig, expectedReason] of [
      ['operator.reset', 'operator-reset'],
      ['project.moved_to_ready', 'moved-to-ready'],
    ]) {
      const resReset = reconcileIssue(crHaltedClosedPrSnap, {
        trigger: trig,
        senderTrusted: true,
        killSwitch: false,
        nowMs: T0,
      });
      assert.equal(resReset.desiredStatus, 'In progress');
      assert.equal(
        resReset.effects.some((e) => e.kind === 'remove-label' && e.label === BRIDGE_CONFIG.needsOwnerLabel),
        true,
      );
      assert.equal(
        resReset.effects.some(
          (e) => e.kind === 'dispatch-worker' && e.modelTier === 'primary' && e.reason === expectedReason,
        ),
        true,
        `${trig} must recover cr_pingpong-halted issue cleanly once open PR is closed`,
      );
    }

    // Non-halted open PRs also reject operator.reset & project.moved_to_ready (use operator.sendback).
    const activeOpenPrSnap = makeSnap({
      projectStatus: 'In review',
      hasNeedsOwnerLabel: false,
      openPr: makePr({
        prNumber: 999,
        checkRuns: [
          {
            id: 1,
            name: BRIDGE_CONFIG.llmReviewCheckName,
            status: 'in_progress',
            conclusion: null,
          },
        ],
      }),
    });
    for (const trig of ['operator.reset', 'project.moved_to_ready']) {
      const noReset = reconcileIssue(activeOpenPrSnap, {
        trigger: trig,
        senderTrusted: true,
        killSwitch: false,
        nowMs: T0,
      });
      assert.equal(noReset.desiredStatus, activeOpenPrSnap.projectStatus);
      assert.deepEqual(noReset.effects, [], `${trig} must be a strict no-op on a non-halted open PR`);
    }

    // Missing LLM Code Review after 3m grace -> ensure review
    const ensureRes = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        openPr: makePr({
          updatedAtMs: T0 - FSM_THRESHOLDS.reviewEnsureGraceMs - 10_000,
          checkRuns: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
            },
          ],
        }),
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      ensureRes.effects.some((e) => e.kind === 'dispatch-review' && e.mode === 'review'),
      true,
    );
  });

  it('normalizes failure signatures and parses timelines deterministically', () => {
    assert.equal(
      normalizeFailureSignature('FAIL 2026-12-20T01:02:03Z abcdef1234 at file.ts:42:10 (150ms)'),
      'fail <ts> <sha> at file.ts:<loc> (<num>)',
    );
    // Equivalence across timestamp, commit SHA, line number, and duration (raw failures dedupe identically!)
    assert.equal(
      normalizeFailureSignature('error at 2026-12-17T10:00:00Z sha deadbeef123 src/a.rs:42:5 123ms'),
      normalizeFailureSignature('error at 2026-12-17T11:22:33Z sha cafebabe456 src/a.rs:99:1 888ms'),
      'raw failures differing only in timestamp, SHA, line number, or duration must normalize identically',
    );
    const rawIdenticalComments = [
      'error at 2026-12-17T10:00:00Z sha deadbeef123 src/a.rs:42:5 123ms',
      'error at 2026-12-17T10:10:00Z sha cafebabe456 src/a.rs:99:1 888ms',
      'error at 2026-12-17T10:20:00Z sha 1234567890a src/a.rs:12:9 45ms',
      'error at 2026-12-17T10:30:00Z sha fedcba98765 src/a.rs:7:2 999ms',
    ].flatMap((sig, idx) => [
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: idx + 1,
          model_tier: 'primary',
          idempotency_key: `worker:101:${idx + 1}`,
        },
        T0 - (20 - idx) * 60_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: idx + 1,
          stage: 'agent',
          signature: sig,
          idempotency_key: `worker:101:${idx + 1}`,
        },
        T0 - (20 - idx) * 60_000 + 5_000,
      ),
    ]);
    assert.equal(
      parseIssueTimeline(rawIdenticalComments, [], T0).consecutiveIdenticalFailures,
      4,
      '4 raw failures differing only in ts/sha/loc/ms must accumulate consecutiveIdenticalFailures === 4',
    );
    assert.equal(
      reconcileIssue(makeSnap({ projectStatus: 'In progress', comments: rawIdenticalComments }), {
        trigger: 'worker.failed',
        killSwitch: false,
        nowMs: T0,
      }).effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow'),
      true,
    );

    // Concurrent webhook + cron duplicate worker dispatch marker with identical idempotency_key:
    // MUST yield 1 attempt, 0 substantiveFailures increments, and 1 reason count (never ghost-counted!).
    const dupDispatchComments = [
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 1,
          model_tier: 'primary',
          reason: `ci-failure:${SHA(1).slice(0, 12)}`,
          idempotency_key: 'worker:101:1',
        },
        T0 - 60_000,
      ),
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 1,
          model_tier: 'primary',
          reason: `ci-failure:${SHA(1).slice(0, 12)}`,
          idempotency_key: 'worker:101:1',
        },
        T0 - 59_000,
      ),
    ];
    const dupTl = parseIssueTimeline(dupDispatchComments, [], T0);
    assert.equal(dupTl.maxAttempt, 1);
    assert.equal(dupTl.substantiveFailures, 0, 'duplicate worker idempotency_key must never count as ghost failure');
    assert.equal(dupTl.workerDispatchesByReason.get(`ci-failure:${SHA(1).slice(0, 12)}`), 1);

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
    assert.equal(parseIssueTimeline([], [], T0).maxAttempt, 0);
  });

  it('preserves full regression coverage: Backlog->unblocked (#1453), CR SHA dedup/stale/PR-replacement, MANUAL dequeue, pr.closed_unmerged/reopened, issue.typed guards, operator.sendback, worker.pr_opened guards, non-blocking Auto-Merge Gate, and L-119 cooldown', () => {
    // (a) Backlog task whose last blocker closes -> In progress + dispatch-worker(reason='unblocked'),
    // and with killSwitch=true -> Ready with 0 dispatches (Bug 1 #1453 / #2649 unblock path)
    const unblockedRun = reconcileIssue(makeSnap({ projectStatus: 'Backlog', openBlockedBy: [] }), {
      trigger: 'blocker.closed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(unblockedRun.desiredStatus, 'In progress');
    assert.equal(
      unblockedRun.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'unblocked'),
      true,
    );
    const unblockedPaused = reconcileIssue(makeSnap({ projectStatus: 'Backlog', openBlockedBy: [] }), {
      trigger: 'blocker.closed',
      killSwitch: true,
      nowMs: T0,
    });
    assert.equal(unblockedPaused.desiredStatus, 'Ready');
    assert.deepEqual(
      unblockedPaused.effects.map((e) => `${e.kind}:${e.status ?? ''}`),
      ['set-project-status:Ready'],
    );

    // Multi-blocker & mixed native + body-text blocker preservation:
    // (1) Backlog task initially blocked by [2200, 2201]: after 2200 closes, openBlockedBy still holds [2201]
    //     -> MUST stay Backlog with 0 worker dispatches until the final blocker closes!
    const multiBlockerRemaining = reconcileIssue(makeSnap({ projectStatus: 'Backlog', openBlockedBy: [2201] }), {
      trigger: 'blocker.closed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(multiBlockerRemaining.desiredStatus, 'Backlog');
    assert.deepEqual(
      multiBlockerRemaining.effects,
      [],
      'closing 1 of 2 blockers ([2200, 2201] -> [2201]) must keep Backlog with 0 dispatches',
    );
    // (2) Mixed native (#200) + body-text (#100) task (#2340): closing native #200 keeps body-text #100 open
    //     (verified in openBlockedBy: [100]) -> MUST stay Backlog with 0 dispatches!
    const mixedNativeBodyRemaining = reconcileIssue(
      makeSnap({ issueNumber: 2340, projectStatus: 'Backlog', openBlockedBy: [100] }),
      { trigger: 'blocker.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(mixedNativeBodyRemaining.desiredStatus, 'Backlog');
    assert.deepEqual(
      mixedNativeBodyRemaining.effects,
      [],
      '#2340: closing native #200 while body-text blocker #100 remains open must keep Backlog with 0 dispatches',
    );

    // #1453 / L-113 slow_used carryover: a former-Halted task whose slow tier was ALREADY spent
    // auto-resumes via blocker.closed on primary, carries slowUsed=true into the fresh cycle, and
    // on 4 consecutive identical failures halts immediately with identical_failure (NEVER re-escalating to slow)!
    const priorSlowHaltedComments = [
      ...[1, 2, 3, 4].flatMap((i) => [
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: i,
            model_tier: 'primary',
            idempotency_key: `worker:101:${i}`,
          },
          T0 - (50 - i) * 60_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 101,
            attempt: i,
            stage: 'judge',
            signature: 'aaaa000011112222',
            idempotency_key: `worker:101:${i}`,
          },
          T0 - (50 - i) * 60_000 + 5_000,
        ),
      ]),
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 5,
          model_tier: 'slow',
          idempotency_key: 'worker:101:5',
        },
        T0 - 40 * 60_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: 5,
          stage: 'judge',
          signature: 'aaaa000011112222',
          idempotency_key: 'worker:101:5',
        },
        T0 - 39 * 60_000,
      ),
      {
        authorLogin: BOT_LOGINS.bridge,
        body: `${BRIDGE_CONFIG.haltMarkerPrefix}${JSON.stringify({ reason: 'identical_failure', attempt: 5 })} -->\nHalted`,
        createdAtMs: T0 - 38 * 60_000,
      },
    ];
    const autoResumedPrimary = reconcileIssue(
      makeSnap({
        projectStatus: 'Backlog',
        hasNeedsOwnerLabel: false,
        comments: priorSlowHaltedComments,
      }),
      { trigger: 'blocker.closed', killSwitch: false, nowMs: T0 - 30 * 60_000 },
    );
    assert.equal(autoResumedPrimary.desiredStatus, 'In progress');
    assert.equal(
      autoResumedPrimary.effects.some(
        (e) => e.kind === 'dispatch-worker' && e.attempt === 6 && e.modelTier === 'primary' && e.reason === 'unblocked',
      ),
      true,
    );
    const postUnblockComments = [
      ...priorSlowHaltedComments,
      ...[6, 7, 8, 9].flatMap((i) => [
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: i,
            model_tier: 'primary',
            reason: i === 6 ? 'unblocked' : 'retry',
            idempotency_key: `worker:101:${i}`,
          },
          T0 - (25 - i) * 60_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 101,
            attempt: i,
            stage: 'agent',
            signature: 'bbbb333344445555',
            idempotency_key: `worker:101:${i}`,
          },
          T0 - (25 - i) * 60_000 + 5_000,
        ),
      ]),
    ];
    assert.equal(parseIssueTimeline(postUnblockComments, [], T0).slowUsed, true, '#1453: slowUsed must carry over');
    const postUnblock4thFail = reconcileIssue(
      makeSnap({ projectStatus: 'In progress', comments: postUnblockComments }),
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assertFullHaltEffects(postUnblock4thFail, 'identical_failure');
    assert.equal(
      postUnblock4thFail.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow'),
      false,
      '#1453 / L-113: attempt after slow_used must NEVER re-escalate to slow',
    );

    // #1453 unblocked CR reset: prior-cycle 10 CHANGES_REQUESTED reviews before unblock MUST NOT
    // carry over to cause immediate cr_pingpong on the 1st CR of the resumed cycle (while preserving slowUsed=true)!
    const priorCrReviews = Array.from({ length: 10 }, (_, idx) => ({
      authorLogin: BOT_LOGINS.review,
      state: 'CHANGES_REQUESTED',
      commitOid: SHA(idx + 1),
      submittedAtMs: T0 - (60 - idx) * 60_000,
    }));
    const unblockedCrComments = [
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 1,
          model_tier: 'slow',
          idempotency_key: 'worker:101:1',
        },
        T0 - 45 * 60_000,
      ),
      {
        authorLogin: BOT_LOGINS.bridge,
        body: `${BRIDGE_CONFIG.haltMarkerPrefix}${JSON.stringify({ reason: 'cr_pingpong', attempt: 1 })} -->\nHalted`,
        createdAtMs: T0 - 40 * 60_000,
      },
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 2,
          model_tier: 'primary',
          reason: 'unblocked',
          idempotency_key: 'worker:101:2',
        },
        T0 - 30 * 60_000,
      ),
      reportComment(
        {
          event: 'worker.pr_opened',
          issue: 101,
          attempt: 2,
          pr: 505,
          head_sha: SHA(20),
          idempotency_key: 'worker:101:2',
        },
        T0 - 20 * 60_000,
      ),
    ];
    const firstCrAfterUnblock = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        historicalPrReviews: priorCrReviews,
        comments: unblockedCrComments,
        openPr: makePr({
          prNumber: 505,
          headSha: SHA(20),
          reviews: [
            {
              authorLogin: BOT_LOGINS.review,
              state: 'CHANGES_REQUESTED',
              commitOid: SHA(20),
              submittedAtMs: T0 - 5_000,
            },
          ],
        }),
      }),
      { trigger: 'review.changes_requested', killSwitch: false, nowMs: T0 },
    );
    assert.equal(firstCrAfterUnblock.haltedReason, undefined, 'unblocked resume must clear prior-cycle CR count');
    assert.equal(
      firstCrAfterUnblock.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'primary'),
      true,
    );
    assert.equal(
      parseIssueTimeline(unblockedCrComments, priorCrReviews, T0).slowUsed,
      true,
      'unblocked resume must still preserve slowUsed=true',
    );

    // (b) review.changes_requested SHA de-duplication (same SHA twice counts as 1) and stale-SHA ignore (CR on SHA1 when head is SHA2)
    const dupCrTl = parseIssueTimeline(
      [],
      [
        {
          authorLogin: BOT_LOGINS.review,
          state: 'CHANGES_REQUESTED',
          commitOid: SHA(1),
          submittedAtMs: T0 - 20_000,
        },
        {
          authorLogin: BOT_LOGINS.review,
          state: 'CHANGES_REQUESTED',
          commitOid: SHA(1),
          submittedAtMs: T0 - 10_000,
        },
      ],
      T0,
    );
    assert.equal(dupCrTl.changesRequestedShas.length, 1);

    const staleCrRes = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        openPr: makePr({
          headSha: SHA(2),
          checkRuns: [
            {
              id: 1,
              name: BRIDGE_CONFIG.llmReviewCheckName,
              status: 'in_progress',
              conclusion: null,
            },
          ],
          reviews: [
            {
              authorLogin: BOT_LOGINS.review,
              state: 'CHANGES_REQUESTED',
              commitOid: SHA(1),
              submittedAtMs: T0 - 5_000,
            },
          ],
        }),
      }),
      { trigger: 'review.changes_requested', killSwitch: false, nowMs: T0 },
    );
    assert.equal(staleCrRes.desiredStatus, 'In review');
    assert.equal(
      staleCrRes.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    // Per-issue cr_pingpong persists across PR replacement (9 SHAs on closed PR #501 + 10th on new PR #502)
    const closedPrReviews = Array.from({ length: 9 }, (_, idx) => ({
      authorLogin: BOT_LOGINS.review,
      state: 'CHANGES_REQUESTED',
      commitOid: SHA(idx + 1),
      submittedAtMs: T0 - (20 - idx) * 60_000,
    }));
    const replacedPrSlow = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        historicalPrReviews: closedPrReviews,
        openPr: makePr({
          prNumber: 502,
          headSha: SHA(10),
          reviews: [
            {
              authorLogin: BOT_LOGINS.review,
              state: 'CHANGES_REQUESTED',
              commitOid: SHA(10),
              submittedAtMs: T0 - 5_000,
            },
          ],
        }),
      }),
      { trigger: 'review.changes_requested', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      replacedPrSlow.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow'),
      true,
    );
    // And via Bridge review-sendback:<sha12> markers alone (cron path without closedPrs) after slowUsed -> cr_pingpong halt!
    const markerComments = Array.from({ length: 9 }, (_, idx) => [
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: idx + 1,
          model_tier: idx === 8 ? 'slow' : 'primary',
          reason: `review-sendback:${SHA(idx + 1)}`,
          idempotency_key: `worker:101:${idx + 1}`,
        },
        T0 - (20 - idx) * 60_000,
      ),
      reportComment(
        {
          event: 'worker.pr_opened',
          issue: 101,
          attempt: idx + 1,
          pr: 501,
          idempotency_key: `worker:101:${idx + 1}`,
        },
        T0 - (20 - idx) * 60_000 + 5_000,
      ),
    ]).flat();
    const replacedPrHalt = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        comments: markerComments,
        openPr: makePr({
          prNumber: 502,
          headSha: SHA(10),
          reviews: [
            {
              authorLogin: BOT_LOGINS.review,
              state: 'CHANGES_REQUESTED',
              commitOid: SHA(10),
              submittedAtMs: T0 - 5_000,
            },
          ],
        }),
      }),
      { trigger: 'review.changes_requested', killSwitch: false, nowMs: T0 },
    );
    assertFullHaltEffects(replacedPrHalt, 'cr_pingpong');

    // (c) pr.dequeued with reason MANUAL is ignored (stays In review, 0 dispatches)
    const manualDeq = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        openPr: makePr({
          reviews: [
            {
              authorLogin: BOT_LOGINS.review,
              state: 'APPROVED',
              commitOid: SHA(1),
              submittedAtMs: T0 - 30_000,
            },
          ],
          checkRuns: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
            },
          ],
        }),
      }),
      { trigger: 'pr.dequeued', dequeueReason: 'MANUAL', killSwitch: false, nowMs: T0 },
    );
    assert.equal(manualDeq.reason, 'manual-dequeue');
    assert.deepEqual(manualDeq.effects, []);

    // (d) pr.closed_unmerged relaunch & issue.reopened relaunch
    const closedUnmerged = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: null }), {
      trigger: 'pr.closed_unmerged',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      closedUnmerged.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'pr-closed-unmerged'),
      true,
    );
    const reopened = reconcileIssue(makeSnap({ projectStatus: 'Done', openPr: null }), {
      trigger: 'issue.reopened',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      reopened.effects.some(
        (e) => e.kind === 'dispatch-worker' && e.reason === 'reopened' && e.modelTier === 'primary',
      ),
      true,
    );

    // Reopening from Done after prior substantive/identical/slow/decompose history starts a clean fresh cycle
    // (launches primary with reset marker, and subsequent 1st failure retries cleanly on primary without halting/slow!)
    const priorClosedHistory = Array.from({ length: 11 }, (_, idx) => [
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: idx + 1,
          model_tier: idx === 10 ? 'slow' : 'primary',
          idempotency_key: `worker:101:${idx + 1}`,
        },
        T0 - (120 - idx) * 60_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: idx + 1,
          stage: 'judge',
          signature: 'prior-closed-identical',
          idempotency_key: `worker:101:${idx + 1}`,
        },
        T0 - (120 - idx) * 60_000 + 5_000,
      ),
    ]).flat();
    const reopenedDirty = reconcileIssue(
      makeSnap({ projectStatus: 'Done', openPr: null, comments: priorClosedHistory }),
      { trigger: 'issue.reopened', killSwitch: false, nowMs: T0 - 20 * 60_000 },
    );
    assert.equal(reopenedDirty.haltedReason, undefined);
    assert.equal(
      reopenedDirty.effects.some((e) => e.kind === 'post-comment' && e.body.includes(BRIDGE_CONFIG.resetMarkerPrefix)),
      true,
    );
    assert.equal(
      reopenedDirty.effects.some(
        (e) => e.kind === 'dispatch-worker' && e.attempt === 12 && e.modelTier === 'primary' && e.reason === 'reopened',
      ),
      true,
    );
    const failAfterReopen = reconcileIssue(
      makeSnap({
        projectStatus: 'In progress',
        comments: [
          ...priorClosedHistory,
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: 12,
              model_tier: 'primary',
              reason: 'reopened',
              idempotency_key: 'worker:101:12',
            },
            T0 - 20 * 60_000,
          ),
          reportComment(
            {
              event: 'worker.failed',
              issue: 101,
              attempt: 12,
              stage: 'judge',
              signature: 'prior-closed-identical',
              idempotency_key: 'worker:101:12',
            },
            T0 - 10 * 60_000,
          ),
        ],
      }),
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(failAfterReopen.haltedReason, undefined, 'reopened cycle must not inherit prior failure counters');
    assert.equal(
      failAfterReopen.effects.some(
        (e) => e.kind === 'dispatch-worker' && e.attempt === 13 && e.modelTier === 'primary',
      ),
      true,
    );

    // (e) issue.typed never relaunches Closed/Done or Halted (needs-owner)
    const typedClosed = reconcileIssue(makeSnap({ state: 'CLOSED', projectStatus: 'Done' }), {
      trigger: 'issue.typed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      typedClosed.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );
    const typedHalted = reconcileIssue(makeSnap({ hasNeedsOwnerLabel: true, projectStatus: 'Backlog' }), {
      trigger: 'issue.typed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      typedHalted.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    // (f) operator.sendback eligibility: trusted sends open PR OR stale-lease (>180m) In progress (no PR)
    // to In progress + worker (docs/HARNESS_V3.md §2); untrusted ignored!
    const sendbackOk = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: makePr() }), {
      trigger: 'operator.sendback',
      senderTrusted: true,
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(sendbackOk.desiredStatus, 'In progress');
    assert.equal(
      sendbackOk.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'operator-sendback'),
      true,
    );
    const sendbackStaleNoPr = reconcileIssue(
      makeSnap({
        projectStatus: 'In progress',
        openPr: null,
        comments: [
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: 1,
              model_tier: 'primary',
              idempotency_key: 'worker:101:1',
            },
            T0 - FSM_THRESHOLDS.staleRecoveryMs - 60_000,
          ),
        ],
      }),
      { trigger: 'operator.sendback', senderTrusted: true, killSwitch: false, nowMs: T0 },
    );
    assert.equal(sendbackStaleNoPr.desiredStatus, 'In progress');
    assert.equal(
      sendbackStaleNoPr.effects.some(
        (e) => e.kind === 'dispatch-worker' && e.attempt === 2 && e.reason === 'operator-sendback',
      ),
      true,
      'stale-lease (>180m) In progress without open PR must allow trusted operator.sendback relaunch',
    );
    // L-119 kill-switch preservation on PR path via stateless deferred-pr-fix marker comment
    // (never overloading bare Project Status = Ready, so an ignored Ready move on an open PR NEVER launches a worker!):
    // (1) killSwitch ON + trusted operator.sendback on open PR -> parks Ready + posts deferred-pr-fix marker (0 dispatches);
    //     intervening killSwitch ON + cron tick (with that marker) -> STAYS Ready with 0 effects (no overwrite, no duplicate);
    //     killSwitch OFF + cron (with that marker) -> moves In progress + dispatches operator-sendback!
    const sendbackKsOn = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: makePr() }), {
      trigger: 'operator.sendback',
      senderTrusted: true,
      killSwitch: true,
      nowMs: T0,
    });
    assert.equal(sendbackKsOn.desiredStatus, 'Ready');
    assert.equal(sendbackKsOn.reason, 'operator-sendback-kill-switch');
    assert.deepEqual(
      sendbackKsOn.effects.map((e) => e.kind),
      ['set-project-status', 'post-comment'],
    );
    const sendbackMarkerFx = sendbackKsOn.effects.find((e) => e.kind === 'post-comment');
    assert.equal(sendbackMarkerFx.body.includes(BRIDGE_CONFIG.deferredPrFixMarkerPrefix), true);
    const deferredSendbackComments = [{ authorLogin: BOT_LOGINS.bridge, body: sendbackMarkerFx.body, createdAtMs: T0 }];

    const sendbackKsStillOnCron = reconcileIssue(
      makeSnap({ projectStatus: 'Ready', openPr: makePr(), comments: deferredSendbackComments }),
      {
        trigger: 'cron',
        killSwitch: true,
        nowMs: T0 + 60_000,
      },
    );
    assert.equal(
      sendbackKsStillOnCron.desiredStatus,
      'Ready',
      'killSwitch=true cron tick MUST keep deferred operator.sendback in Ready (never overwrite to In review!)',
    );
    assert.deepEqual(sendbackKsStillOnCron.effects, []);

    const sendbackKsResumed = reconcileIssue(
      makeSnap({ projectStatus: 'Ready', openPr: makePr(), comments: deferredSendbackComments }),
      {
        trigger: 'cron',
        killSwitch: false,
        nowMs: T0 + 120_000,
      },
    );
    assert.equal(sendbackKsResumed.desiredStatus, 'In progress');
    assert.equal(
      sendbackKsResumed.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'operator-sendback'),
      true,
      'cron after kill-switch OFF must resume deferred operator.sendback on open PR from bridge marker',
    );

    // (1a) Bare Ready Project Status on an open PR WITHOUT a deferred-pr-fix marker (e.g. after ignored
    //      operator Ready move) MUST dispatch 0 workers on cron and snap cleanly back to In review!
    const bareReadyOpenPrCron = reconcileIssue(
      makeSnap({
        projectStatus: 'Ready',
        openPr: makePr({
          autoMergeEnabled: true,
          reviews: [
            {
              authorLogin: BOT_LOGINS.review,
              state: 'APPROVED',
              commitOid: SHA(1),
              submittedAtMs: T0 - 30_000,
            },
          ],
          checkRuns: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
            },
          ],
        }),
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 + 120_000 },
    );
    assert.equal(bareReadyOpenPrCron.desiredStatus, 'In review');
    assert.equal(
      bareReadyOpenPrCron.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
      'bare Ready status on an open PR without deferred-pr-fix marker must NEVER dispatch a worker',
    );

    // (1b) killSwitch ON + pr.dequeued needing fix (unapproved/failing) persists Ready + deferred-pr-fix marker
    //      and resumes merge-conflict worker on the first cron tick after kill-switch OFF!
    const deqFixKsOn = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: makePr() }), {
      trigger: 'pr.dequeued',
      killSwitch: true,
      nowMs: T0,
    });
    assert.equal(deqFixKsOn.desiredStatus, 'Ready');
    assert.equal(deqFixKsOn.reason, 'dequeued-fix-kill-switch');
    const deqMarkerFx = deqFixKsOn.effects.find((e) => e.kind === 'post-comment');
    assert.ok(deqMarkerFx && deqMarkerFx.body.includes('"reason":"merge-conflict"'));
    const deqFixResumed = reconcileIssue(
      makeSnap({
        projectStatus: 'Ready',
        openPr: makePr(),
        comments: [{ authorLogin: BOT_LOGINS.bridge, body: deqMarkerFx.body, createdAtMs: T0 }],
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 + 120_000 },
    );
    assert.equal(deqFixResumed.desiredStatus, 'In progress');
    assert.equal(
      deqFixResumed.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'merge-conflict'),
      true,
    );

    // (2) killSwitch ON + matching-attempt worker.failed on open PR -> parks Ready + deferred-pr-fix marker;
    //     killSwitch OFF + cron -> moves In progress + dispatches retry!
    const wfOnPrComments = [
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 1,
          model_tier: 'primary',
          idempotency_key: 'worker:101:1',
        },
        T0 - 60_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: 1,
          stage: 'judge',
          signature: 'ks-pr-fail',
          idempotency_key: 'worker:101:1',
        },
        T0 - 5_000,
      ),
    ];
    const wfPrKsOn = reconcileIssue(
      makeSnap({ projectStatus: 'In review', openPr: makePr(), comments: wfOnPrComments }),
      { trigger: 'worker.failed', killSwitch: true, nowMs: T0 },
    );
    assert.equal(wfPrKsOn.desiredStatus, 'Ready');
    assert.equal(wfPrKsOn.reason, 'worker-failed-kill-switch');
    assert.equal(
      wfPrKsOn.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );
    const wfMarkerFx = wfPrKsOn.effects.find((e) => e.kind === 'post-comment');
    assert.ok(wfMarkerFx && wfMarkerFx.body.includes('"reason":"worker-failed"'));
    const wfPrKsResumed = reconcileIssue(
      makeSnap({
        projectStatus: 'Ready',
        openPr: makePr(),
        comments: [...wfOnPrComments, { authorLogin: BOT_LOGINS.bridge, body: wfMarkerFx.body, createdAtMs: T0 }],
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 + 120_000 },
    );
    assert.equal(wfPrKsResumed.desiredStatus, 'In progress');
    assert.equal(
      wfPrKsResumed.effects.some((e) => e.kind === 'dispatch-worker' && e.attempt === 2 && e.reason === 'retry'),
      true,
      'cron after kill-switch OFF must resume deferred Ready worker.failed on open PR',
    );
    const sendbackUntrusted = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        openPr: makePr({
          checkRuns: [
            {
              id: 1,
              name: BRIDGE_CONFIG.llmReviewCheckName,
              status: 'in_progress',
              conclusion: null,
            },
          ],
        }),
      }),
      { trigger: 'operator.sendback', senderTrusted: false, killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      sendbackUntrusted.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    // (g) worker.pr_opened rejected / no-op without live PR for Halted, Backlog, Ready, and Done
    for (const snap of [
      makeSnap({ hasNeedsOwnerLabel: true, projectStatus: 'Backlog' }),
      makeSnap({ openBlockedBy: [99], projectStatus: 'Backlog' }),
      makeSnap({ projectStatus: 'Ready' }),
      makeSnap({ state: 'CLOSED', projectStatus: 'Done' }),
    ]) {
      const r = reconcileIssue(snap, { trigger: 'worker.pr_opened', killSwitch: false, nowMs: T0 });
      assert.equal(
        r.effects.some((e) => e.kind === 'dispatch-worker' || e.kind === 'dispatch-review'),
        false,
      );
      assert.notEqual(r.desiredStatus, 'In review');
    }

    // (h) Non-blocking 'Auto-Merge Gate (review)' failure is ignored (stays In review & still eligible for auto-merge!)
    const autoMergeGateFail = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        openPr: makePr({
          reviews: [
            {
              authorLogin: BOT_LOGINS.review,
              state: 'APPROVED',
              commitOid: SHA(1),
              submittedAtMs: T0 - 30_000,
            },
          ],
          checkRuns: [
            {
              id: 1,
              name: BRIDGE_CONFIG.requiredTier0CheckName,
              status: 'completed',
              conclusion: 'success',
            },
            { id: 2, name: 'Auto-Merge Gate (review)', status: 'completed', conclusion: 'failure' },
          ],
        }),
      }),
      { trigger: 'check_suite', killSwitch: false, nowMs: T0 },
    );
    assert.equal(autoMergeGateFail.desiredStatus, 'In review');
    assert.equal(
      autoMergeGateFail.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );
    assert.equal(
      autoMergeGateFail.effects.some((e) => e.kind === 'dispatch-review' && e.mode === 'auto-merge'),
      true,
    );

    // (i) L-119 stateless deferral + 120s autoMergeRecheckCooldownMs enforcement on resumed cron ticks (ADR-017)
    const recentlyDispatchedPr = makePr({
      reviews: [
        {
          authorLogin: BOT_LOGINS.review,
          state: 'APPROVED',
          commitOid: SHA(1),
          submittedAtMs: T0 - 30_000,
        },
      ],
      checkRuns: [
        {
          id: 1,
          name: BRIDGE_CONFIG.requiredTier0CheckName,
          status: 'completed',
          conclusion: 'success',
        },
      ],
      comments: [
        dispatchComment(
          {
            target: 'review-recheck',
            pr: 501,
            head_sha: SHA(1),
            mode: 'auto-merge',
            idempotency_key: `review:recheck:501:${SHA(1)}`,
          },
          T0 - 30_000,
        ),
      ],
    });
    const inCool = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: recentlyDispatchedPr }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(
      inCool.effects.some((e) => e.kind === 'dispatch-review'),
      false,
    );

    // (j) issue.opened with authorTrusted=false or isTask=false parks with 0 effects
    for (const badOpen of [makeSnap({ authorTrusted: false }), makeSnap({ isTask: false })]) {
      const r = reconcileIssue(badOpen, { trigger: 'issue.opened', killSwitch: false, nowMs: T0 });
      assert.equal(r.desiredStatus, null);
      assert.deepEqual(r.effects, []);
    }

    // (k) cron NEVER wakes a needs-owner / Halted issue; blocker.closed while needs-owner stays halted
    const cronHalted = reconcileIssue(makeSnap({ hasNeedsOwnerLabel: true, projectStatus: 'Backlog' }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(cronHalted.desiredStatus, 'Backlog');
    assert.deepEqual(cronHalted.effects, []);
    const blockerStillNeedsOwner = reconcileIssue(makeSnap({ hasNeedsOwnerLabel: true, projectStatus: 'Backlog' }), {
      trigger: 'blocker.closed',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(blockerStillNeedsOwner.desiredStatus, 'Backlog');
    assert.deepEqual(blockerStillNeedsOwner.effects, []);

    // (l) operator.sendback no-ops for blocked Backlog, needs-owner Halted, Ready (no PR), and Running in-flight!
    for (const noSendbackSnap of [
      makeSnap({ openBlockedBy: [88], projectStatus: 'Backlog' }),
      makeSnap({ hasNeedsOwnerLabel: true, projectStatus: 'Backlog' }),
      makeSnap({ projectStatus: 'Ready', openPr: null }),
      makeSnap({
        projectStatus: 'In progress',
        openPr: makePr(),
        comments: [
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: 1,
              model_tier: 'primary',
              idempotency_key: 'worker:101:1',
            },
            T0 - 60_000,
          ),
        ],
      }),
    ]) {
      const r = reconcileIssue(noSendbackSnap, {
        trigger: 'operator.sendback',
        senderTrusted: true,
        killSwitch: false,
        nowMs: T0,
      });
      assert.equal(
        r.effects.some((e) => e.kind === 'dispatch-worker'),
        false,
      );
    }

    // (m) worker.failed(stage='open-pr') with a live queued PR (GH006) parks In review with 0 worker/decompose
    // dispatches AND strictly leaves substantive/identical failure counters at 0 (both while queued with an
    // opaque signature and after dequeue/close for GH006 signatures)!
    const queuedOpenPrComments = [
      dispatchComment(
        {
          target: 'worker',
          issue: 101,
          attempt: 1,
          model_tier: 'primary',
          idempotency_key: 'worker:101:1',
        },
        T0 - 60_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: 1,
          stage: 'open-pr',
          signature: 'GH006: queued for merging cannot be updated',
          idempotency_key: 'worker:101:1',
        },
        T0 - 5_000,
      ),
    ];
    const openPrQueued = reconcileIssue(
      makeSnap({
        projectStatus: 'In progress',
        openPr: makePr({ inMergeQueue: true }),
        comments: queuedOpenPrComments,
      }),
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(openPrQueued.desiredStatus, 'In review');
    assert.equal(openPrQueued.reason, 'pr-in-merge-queue');
    assert.equal(
      openPrQueued.effects.some((e) => e.kind === 'dispatch-worker' || e.kind === 'dispatch-pm'),
      false,
    );
    const queuedTl = parseIssueTimeline(queuedOpenPrComments, [], T0, { queuedPrNumber: 501 });
    assert.equal(queuedTl.substantiveFailures, 0, 'queued open-pr failure must not increment substantiveFailures');
    assert.equal(queuedTl.consecutiveIdenticalFailures, 0);
    assert.equal(queuedTl.lastFailureSignature, null);
    assert.equal(queuedTl.lastReportWasSubstantiveFailure, false);
    const opaqueQueuedTl = parseIssueTimeline(
      [
        queuedOpenPrComments[0],
        reportComment(
          {
            event: 'worker.failed',
            issue: 101,
            attempt: 1,
            stage: 'open-pr',
            signature: 'a1b2c3d4e5f60708',
            idempotency_key: 'worker:101:1',
          },
          T0 - 5_000,
        ),
      ],
      [],
      T0,
      { queuedPrNumber: 501 },
    );
    assert.equal(
      opaqueQueuedTl.substantiveFailures,
      0,
      'hashed open-pr failure while PR is live in Merge Queue must leave substantiveFailures unchanged',
    );
    // Even after dequeue (queuedPrNumber: null), GH006 open-pr failure does not inflate substantiveFailures
    // or trip decomposeCadence (3) prematurely after 2 real failures!
    const afterDeqComments = [
      ...queuedOpenPrComments,
      ...[2, 3].flatMap((a) => [
        dispatchComment(
          { target: 'worker', issue: 101, attempt: a, model_tier: 'primary', idempotency_key: `worker:101:${a}` },
          T0 + a * 60_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 101,
            attempt: a,
            stage: 'judge',
            signature: `real-fail-${a}`,
            idempotency_key: `worker:101:${a}`,
          },
          T0 + a * 60_000 + 5_000,
        ),
      ]),
    ];
    const afterDeqTl = parseIssueTimeline(afterDeqComments, [], T0 + 300_000);
    assert.equal(afterDeqTl.substantiveFailures, 2, 'prior GH006 queued open-pr failure must not count post-dequeue');
    const afterDeqRes = reconcileIssue(
      makeSnap({ projectStatus: 'In progress', openPr: null, comments: afterDeqComments }),
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 + 300_000 },
    );
    assert.equal(
      afterDeqRes.effects.some((e) => e.kind === 'dispatch-pm' && e.mode === 'decompose'),
      false,
      '2 real failures + 1 prior GH006 queued open-pr failure must not trip decomposeCadence=3 early',
    );

    // (n) Draft agent PR is held in place (never falls through to launch a duplicate worker!)
    const draftHeld = reconcileIssue(makeSnap({ projectStatus: 'In progress', openPr: makePr({ isDraft: true }) }), {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(draftHeld.reason, 'draft-pr-held');
    assert.deepEqual(draftHeld.effects, []);

    // (o) Closed completed Task under killSwitch=true defers BOTH pm replenish AND Done;
    // even if Project Status was ALREADY 'Done' (e.g. manual edit / Project automation) before the
    // webhook ran without a replenish dispatch, it parks back in 'In review' so cron Step 1's
    // `is:closed -status:Done` scan picks it up on resume and emits dispatch-pm(replenish) BEFORE Done!
    // Already-replenished Done tasks stay 'Done' with 0 effects.
    const closedSnap = makeSnap({
      state: 'CLOSED',
      stateReason: 'completed',
      projectStatus: 'In review',
    });
    const closedKs = reconcileIssue(closedSnap, {
      trigger: 'issue.closed',
      killSwitch: true,
      nowMs: T0,
    });
    assert.equal(closedKs.reason, 'closed-replenish-deferred-kill-switch');
    assert.deepEqual(closedKs.effects, []);

    const closedAlreadyDoneKs = reconcileIssue(
      makeSnap({ state: 'CLOSED', stateReason: 'completed', projectStatus: 'Done' }),
      { trigger: 'issue.closed', killSwitch: true, nowMs: T0 },
    );
    assert.equal(closedAlreadyDoneKs.reason, 'closed-replenish-deferred-kill-switch');
    assert.equal(closedAlreadyDoneKs.desiredStatus, 'In review');
    assert.deepEqual(
      closedAlreadyDoneKs.effects.map((e) => `${e.kind}:${e.status ?? ''}`),
      ['set-project-status:In review'],
      'issue.closed under killSwitch=true with status=Done must park non-Done so cron picks up replenish after resume',
    );
    const closedAlreadyReplenishedKs = reconcileIssue(
      makeSnap({
        state: 'CLOSED',
        stateReason: 'completed',
        projectStatus: 'Done',
        comments: [
          dispatchComment(
            { target: 'pm', issue: 101, mode: 'replenish', idempotency_key: 'pm:replenish:101' },
            T0 - 60_000,
          ),
        ],
      }),
      { trigger: 'issue.closed', killSwitch: true, nowMs: T0 },
    );
    assert.equal(closedAlreadyReplenishedKs.desiredStatus, 'Done');
    assert.deepEqual(closedAlreadyReplenishedKs.effects, []);

    // Even when Project Status is ALREADY 'Done' (dropped webhook / failed dispatch-pm / Project automation)
    // OR when commentsTruncated is true on a long-lived >1000-comment Task, BOTH issue.closed AND cron
    // with killSwitch=false emit dispatch-pm(replenish) with deterministic idempotency_key `pm:replenish:<issue>`
    // (deduped by executeEffects's backward-paginated lookup and dispatch.yml's full-history dedup) so replenish
    // is never permanently suppressed!
    for (const trig of ['issue.closed', 'cron']) {
      const doneNeedsReplenish = reconcileIssue(
        makeSnap({ state: 'CLOSED', stateReason: 'completed', projectStatus: 'Done' }),
        { trigger: trig, killSwitch: false, nowMs: T0 },
      );
      assert.equal(
        doneNeedsReplenish.effects.some(
          (e) => e.kind === 'dispatch-pm' && e.mode === 'replenish' && e.idempotencyKey === 'pm:replenish:101',
        ),
        true,
        `${trig} on already-Done closed Task without replenish marker must dispatch pm replenish`,
      );
    }
    const doneTruncated = reconcileIssue(
      makeSnap({
        state: 'CLOSED',
        stateReason: 'completed',
        projectStatus: 'Done',
        commentsTruncated: true,
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 },
    );
    assert.equal(doneTruncated.desiredStatus, 'Done');
    assert.deepEqual(
      doneTruncated.effects.map((e) => `${e.kind}:${e.mode ?? ''}:${e.idempotencyKey ?? ''}`),
      ['dispatch-pm:replenish:pm:replenish:101'],
      'already-Done closed Task with truncated comments must still emit deterministic pm:replenish:<issue>',
    );

    const closedResumed = reconcileIssue(closedSnap, {
      trigger: 'cron',
      killSwitch: false,
      nowMs: T0 + 120_000,
    });
    assert.equal(closedResumed.desiredStatus, 'Done');
    assert.deepEqual(
      closedResumed.effects.map((e) => e.kind),
      ['dispatch-pm', 'set-project-status'],
    );
    assert.equal(closedResumed.effects[0].mode, 'replenish');
    assert.equal(closedResumed.effects[1].status, 'Done');

    const closedByOtherTrigger = reconcileIssue(closedSnap, {
      trigger: 'pr.closed_unmerged',
      killSwitch: false,
      nowMs: T0 + 10_000,
    });
    assert.deepEqual(
      closedByOtherTrigger.effects.map((e) => e.kind),
      ['dispatch-pm', 'set-project-status'],
    );
    assert.equal(closedByOtherTrigger.effects[0].mode, 'replenish');

    const closedTruncated = reconcileIssue(
      makeSnap({
        state: 'CLOSED',
        stateReason: 'completed',
        projectStatus: 'In review',
        commentsTruncated: true,
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 },
    );
    assert.equal(closedTruncated.desiredStatus, 'Done');
    assert.deepEqual(
      closedTruncated.effects.map((e) => `${e.kind}:${e.mode ?? e.status ?? ''}`),
      ['dispatch-pm:replenish', 'set-project-status:Done'],
      'closed Task in In review with truncated comments must emit deterministic pm replenish before Done',
    );
    assert.equal(closedTruncated.effects[0].idempotencyKey, 'pm:replenish:101');

    const closedTruncatedKs = reconcileIssue(
      makeSnap({
        state: 'CLOSED',
        stateReason: 'completed',
        projectStatus: 'Done',
        commentsTruncated: true,
      }),
      { trigger: 'issue.closed', killSwitch: true, nowMs: T0 },
    );
    assert.equal(closedTruncatedKs.reason, 'closed-replenish-deferred-kill-switch');
    assert.equal(closedTruncatedKs.desiredStatus, 'In review');
    assert.deepEqual(
      closedTruncatedKs.effects.map((e) => `${e.kind}:${e.status ?? ''}`),
      ['set-project-status:In review'],
      'closed Task with truncated comments under killSwitch=true must park non-Done so cron replenishes after resume',
    );

    const closedKsOrphan = reconcileIssue(
      makeSnap({
        state: 'CLOSED',
        stateReason: 'completed',
        projectStatus: 'In review',
        openPr: makePr(),
      }),
      { trigger: 'issue.closed', killSwitch: true, nowMs: T0 },
    );
    const orphanFx = closedKsOrphan.effects.find((e) => e.kind === 'close-orphan-pr');
    assert.ok(orphanFx);
    assert.equal(orphanFx.suppressComment, true);
    assert.equal(
      closedKsOrphan.effects.some((e) => e.kind === 'set-project-status' && e.status === 'Done'),
      false,
    );

    // (p) ADR-002 / L-130: PR-backed runs that expire without posting a report MUST recover even
    // when CI, CHANGES_REQUESTED, and mergeable signals are completely clean!
    const prStaleAtBoundary = reconcileIssue(
      makeSnap({
        projectStatus: 'In progress',
        openPr: makePr({ mergeable: 'MERGEABLE', reviews: [], checkRuns: [] }),
        comments: [
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: 2,
              model_tier: 'primary',
              reason: 'operator-sendback',
              idempotency_key: 'worker:101:2',
            },
            T0 - FSM_THRESHOLDS.staleRecoveryMs,
          ),
        ],
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 },
    );
    assert.equal(prStaleAtBoundary.reason, 'active-run-in-flight');
    assert.deepEqual(prStaleAtBoundary.effects, []);

    const prStaleRecovered = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        openPr: makePr({ mergeable: 'MERGEABLE', reviews: [], checkRuns: [] }),
        comments: [
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: 2,
              model_tier: 'primary',
              reason: 'operator-sendback',
              idempotency_key: 'worker:101:2',
            },
            T0 - FSM_THRESHOLDS.staleRecoveryMs - 1,
          ),
        ],
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 },
    );
    assert.equal(prStaleRecovered.desiredStatus, 'In progress');
    assert.equal(
      prStaleRecovered.effects.some(
        (e) =>
          e.kind === 'dispatch-worker' && e.attempt === 3 && e.modelTier === 'primary' && e.reason === 'stale-recovery',
      ),
      true,
      'PR-backed stale worker run (>180m) with clean CI/CR/conflict must recover cleanly',
    );

    // PR-backed stale worker run honors effectiveSubstantive (+1) -> slow escalation then substantive_cap halt
    const mkPrPriorSubstantive = (slowUsed) =>
      Array.from({ length: FSM_THRESHOLDS.maxSubstantiveFailures - 1 }, (_, idx) => [
        dispatchComment(
          {
            target: 'worker',
            issue: 101,
            attempt: idx + 1,
            model_tier: slowUsed && idx === 10 ? 'slow' : 'primary',
            idempotency_key: `worker:101:${idx + 1}`,
          },
          T0 - (400 - idx * 10) * 60_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 101,
            attempt: idx + 1,
            stage: 'judge',
            signature: `pr-stale-sig-${idx}`,
            idempotency_key: `worker:101:${idx + 1}`,
          },
          T0 - (400 - idx * 10) * 60_000 + 60_000,
        ),
      ]).flat();

    const prStaleSlow = reconcileIssue(
      makeSnap({
        projectStatus: 'In progress',
        openPr: makePr({ mergeable: 'MERGEABLE', reviews: [], checkRuns: [] }),
        comments: [
          ...mkPrPriorSubstantive(false),
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: 12,
              model_tier: 'primary',
              reason: 'operator-sendback',
              idempotency_key: 'worker:101:12',
            },
            T0 - FSM_THRESHOLDS.staleRecoveryMs - 1,
          ),
        ],
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      prStaleSlow.effects.some(
        (e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow' && e.reason === 'stale-lease-slow',
      ),
      true,
      'PR-backed stale run reaching substantive cap with !slowUsed must escalate to slow',
    );

    const prStaleHalt = reconcileIssue(
      makeSnap({
        projectStatus: 'In progress',
        openPr: makePr({ mergeable: 'MERGEABLE', reviews: [], checkRuns: [] }),
        comments: [
          ...mkPrPriorSubstantive(true),
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: 12,
              model_tier: 'primary',
              reason: 'operator-sendback',
              idempotency_key: 'worker:101:12',
            },
            T0 - FSM_THRESHOLDS.staleRecoveryMs - 1,
          ),
        ],
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 },
    );
    assertFullHaltEffects(prStaleHalt, 'substantive_cap');

    // Expired uncompleted PR-backed pm:decompose dispatch (>= pmActiveWindowMs) also recovers and clears once worker runs!
    const prDecomposeComments = [
      dispatchComment(
        { target: 'worker', issue: 101, attempt: 1, model_tier: 'primary', idempotency_key: 'worker:101:1' },
        T0 - 60 * 60_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 101,
          attempt: 1,
          stage: 'judge',
          signature: 'sig-1',
          idempotency_key: 'worker:101:1',
        },
        T0 - 50 * 60_000,
      ),
      dispatchComment(
        { target: 'pm', issue: 101, mode: 'decompose', idempotency_key: 'pm:decompose:101:1:1' },
        T0 - FSM_THRESHOLDS.pmActiveWindowMs,
      ),
    ];
    const prPmActive = reconcileIssue(
      makeSnap({
        projectStatus: 'In progress',
        openPr: makePr({ mergeable: 'MERGEABLE', reviews: [], checkRuns: [] }),
        comments: prDecomposeComments,
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 - 1 },
    );
    assert.equal(prPmActive.reason, 'active-run-in-flight');
    assert.deepEqual(prPmActive.effects, []);

    const prPmStaleRecovered = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        openPr: makePr({ mergeable: 'MERGEABLE', reviews: [], checkRuns: [] }),
        comments: prDecomposeComments,
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 },
    );
    assert.equal(prPmStaleRecovered.desiredStatus, 'In progress');
    assert.equal(
      prPmStaleRecovered.effects.some(
        (e) => e.kind === 'dispatch-worker' && e.attempt === 2 && e.reason === 'pm-stale-retry',
      ),
      true,
      'expired uncompleted PR-backed pm:decompose must relaunch worker even when CI/CR/conflict are clean',
    );

    const prPmClearedAfterWorker = reconcileIssue(
      makeSnap({
        projectStatus: 'In review',
        openPr: makePr({
          mergeable: 'MERGEABLE',
          reviews: [],
          checkRuns: [{ id: 1, name: BRIDGE_CONFIG.llmReviewCheckName, status: 'in_progress', conclusion: null }],
        }),
        comments: [
          ...prDecomposeComments,
          dispatchComment(
            {
              target: 'worker',
              issue: 101,
              attempt: 2,
              model_tier: 'primary',
              reason: 'pm-stale-retry',
              idempotency_key: 'worker:101:2',
            },
            T0,
          ),
          reportComment(
            { event: 'worker.pr_opened', issue: 101, attempt: 2, pr: 501, idempotency_key: 'worker:101:2' },
            T0 + 60_000,
          ),
        ],
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 + 120_000 },
    );
    assert.equal(prPmClearedAfterWorker.desiredStatus, 'In review');
    assert.deepEqual(
      prPmClearedAfterWorker.effects,
      [],
      'subsequent worker launch + pr_opened must clear stalePmDecomposeDispatch without looping',
    );

    // No-PR pr.dequeued is a strict no-op (never falls through to launch a redundant worker)
    const noPrDeq = reconcileIssue(makeSnap({ projectStatus: 'In review', openPr: null }), {
      trigger: 'pr.dequeued',
      killSwitch: false,
      nowMs: T0,
    });
    assert.equal(noPrDeq.reason, 'pr-dequeued-without-live-pr');
    assert.deepEqual(noPrDeq.effects, []);
  });

  it('guards blocked parents with open PRs from dispatch/halt across all PR-retry paths and auto-dispatches on unblock', () => {
    const crPr = makePr({
      prNumber: 3220,
      headRef: 'agent/issue-3114',
      headSha: SHA(31),
      reviews: Array.from({ length: 10 }, (_, idx) => ({
        authorLogin: BOT_LOGINS.review,
        state: 'CHANGES_REQUESTED',
        commitOid: SHA(idx === 9 ? 31 : idx + 1),
        submittedAtMs: T0 - (10 - idx) * 60_000,
      })),
    });
    const failingCiPr = makePr({
      prNumber: 3170,
      headRef: 'agent/issue-2020',
      headSha: SHA(20),
      checkRuns: [{ id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'failure' }],
    });
    const conflictingPr = makePr({
      prNumber: 3085,
      headRef: 'agent/issue-3085',
      headSha: SHA(30),
      mergeable: 'CONFLICTING',
    });
    const approvedGreenPr = makePr({
      prNumber: 3090,
      headRef: 'agent/issue-3090',
      headSha: SHA(32),
      reviews: [{ authorLogin: BOT_LOGINS.review, state: 'APPROVED', commitOid: SHA(32), submittedAtMs: T0 - 30_000 }],
      checkRuns: [{ id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' }],
    });
    const fourIdenticalWithSlowComments = [1, 2, 3, 4].flatMap((i) => [
      dispatchComment(
        {
          target: 'worker',
          issue: 3114,
          attempt: i,
          model_tier: i === 4 ? 'slow' : 'primary',
          reason: `review-sendback:${SHA(31)}`,
          idempotency_key: `worker:3114:${i}`,
        },
        T0 - (20 - i) * 60_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 3114,
          attempt: i,
          stage: 'agent',
          signature: '96ce7f02cc0f70e5',
          idempotency_key: `worker:3114:${i}`,
        },
        T0 - (20 - i) * 60_000 + 5_000,
      ),
    ]);
    const pmNoopComments = [
      dispatchComment(
        { target: 'worker', issue: 3224, attempt: 1, model_tier: 'primary', idempotency_key: 'worker:3224:1' },
        T0 - 600_000,
      ),
      reportComment(
        { event: 'worker.pr_opened', issue: 3224, attempt: 1, pr: 3225, idempotency_key: 'worker:3224:1' },
        T0 - 540_000,
      ),
      dispatchComment(
        { target: 'pm', issue: 3224, mode: 'decompose', idempotency_key: 'pm:decompose:3224:1:1' },
        T0 - 300_000,
      ),
      reportComment(
        { event: 'pm.done', issue: 3224, prereqs: [], idempotency_key: 'pm:decompose:3224:1:1' },
        T0 - 10_000,
      ),
    ];
    const pmFailedComments = [
      ...pmNoopComments.slice(0, 3),
      reportComment(
        { event: 'pm.failed', issue: 3224, signature: 'pm-err', idempotency_key: 'pm:decompose:3224:1:1' },
        T0 - 10_000,
      ),
    ];
    const restackComments = [
      dispatchComment(
        { target: 'worker', issue: 3085, attempt: 1, model_tier: 'primary', idempotency_key: 'worker:3085:1' },
        T0 - 300_000,
      ),
      reportComment(
        { event: 'worker.pr_opened', issue: 3085, attempt: 1, pr: 3085, idempotency_key: 'worker:3085:1' },
        T0 - 240_000,
      ),
      {
        authorLogin: BOT_LOGINS.worker,
        body: '<!-- harness-v3:restack-conflict pr=#3085 -->\nRestack conflict',
        createdAtMs: T0 - 5_000,
      },
    ];
    const staleWorkerComments = [
      dispatchComment(
        { target: 'worker', issue: 3114, attempt: 1, model_tier: 'primary', idempotency_key: 'worker:3114:1' },
        T0 - FSM_THRESHOLDS.staleRecoveryMs - 1_000,
      ),
    ];

    // 1. Blocked parent WITH open PR must NEVER dispatch worker/PM/auto-merge and NEVER halt (needs-owner)
    //    across review-sendback, ci-failure, codeql.blocked, restack-conflict, worker.failed, pm.done,
    //    pm.failed, pr.dequeued, operator.sendback, stale worker, and cron!
    const blockedCases = [
      [
        'review-sendback (even at 10 CR SHAs + 4 identical + slowUsed)',
        {
          issueNumber: 3114,
          projectStatus: 'In review',
          openBlockedBy: [3235],
          openPr: crPr,
          comments: fourIdenticalWithSlowComments,
        },
        'review.changes_requested',
      ],
      [
        'ci-failure (check_suite)',
        {
          issueNumber: 2020,
          projectStatus: 'In review',
          openBlockedBy: [3257],
          openPr: failingCiPr,
          comments: fourIdenticalWithSlowComments,
        },
        'check_suite',
      ],
      [
        'codeql.blocked',
        { issueNumber: 2020, projectStatus: 'In review', openBlockedBy: [3257], openPr: failingCiPr },
        'codeql.blocked',
      ],
      [
        'restack-conflict (pr.conflict)',
        {
          issueNumber: 3085,
          projectStatus: 'In review',
          openBlockedBy: [3250],
          openPr: conflictingPr,
          comments: restackComments,
        },
        'pr.conflict',
      ],
      [
        'pr.dequeued needing fix',
        { issueNumber: 3085, projectStatus: 'In review', openBlockedBy: [3250], openPr: conflictingPr },
        'pr.dequeued',
      ],
      [
        'worker.failed (4x identical + slowUsed, must NOT halt!)',
        {
          issueNumber: 3114,
          projectStatus: 'In progress',
          openBlockedBy: [3235],
          openPr: crPr,
          comments: fourIdenticalWithSlowComments,
        },
        'worker.failed',
      ],
      [
        'pm.done noop (pm-noop-retry)',
        {
          issueNumber: 3224,
          projectStatus: 'In progress',
          openBlockedBy: [3254],
          openPr: makePr({ prNumber: 3225, headRef: 'agent/issue-3224' }),
          comments: pmNoopComments,
        },
        'pm.done',
      ],
      [
        'pm.failed (pm-failed-retry)',
        {
          issueNumber: 3224,
          projectStatus: 'In progress',
          openBlockedBy: [3254],
          openPr: makePr({ prNumber: 3225, headRef: 'agent/issue-3224' }),
          comments: pmFailedComments,
        },
        'pm.failed',
      ],
      [
        'cron with pm-noop-retry / ci-failure / restack',
        {
          issueNumber: 3224,
          projectStatus: 'In review',
          openBlockedBy: [3254],
          openPr: failingCiPr,
          comments: pmNoopComments,
        },
        'cron',
      ],
      [
        'cron with stale worker >180m',
        {
          issueNumber: 3114,
          projectStatus: 'In progress',
          openBlockedBy: [3235],
          openPr: crPr,
          comments: staleWorkerComments,
        },
        'cron',
      ],
      [
        'operator.sendback while blocked',
        { issueNumber: 3114, projectStatus: 'In review', openBlockedBy: [3235], openPr: crPr },
        'operator.sendback',
      ],
      [
        'approved green PR while blocked (must NOT auto-merge)',
        { issueNumber: 3090, projectStatus: 'In review', openBlockedBy: [3257], openPr: approvedGreenPr },
        'review.approved',
      ],
      [
        'partial unblock (2nd blocker still open)',
        { issueNumber: 3114, projectStatus: 'Backlog', openBlockedBy: [3257], openPr: crPr },
        'blocker.closed',
      ],
    ];
    for (const [label, snapOverrides, trigger] of blockedCases) {
      const res = reconcileIssue(makeSnap(snapOverrides), {
        trigger,
        senderTrusted: true,
        killSwitch: false,
        nowMs: T0,
        ...(trigger === 'codeql.blocked' ? { prNumber: 3170, headSha: SHA(20) } : {}),
      });
      assert.equal(res.desiredStatus, 'Backlog', `${label}: must park in Backlog`);
      assert.equal(res.reason, 'blocked-with-open-pr', `${label}: expected blocked-with-open-pr`);
      assert.equal(res.haltedReason, undefined, `${label}: must NEVER halt while blocked`);
      assert.equal(
        res.effects.some(
          (e) =>
            e.kind === 'dispatch-worker' ||
            e.kind === 'dispatch-pm' ||
            e.kind === 'dispatch-review' ||
            e.kind === 'add-label' ||
            e.kind === 'post-comment',
        ),
        false,
        `${label}: must emit zero dispatch/label/halt effects while blocked`,
      );
    }

    // Already-parked Backlog blocked parent emits 0 effects on cron (idempotent, 0 API writes).
    const blockedIdempotent = reconcileIssue(
      makeSnap({ issueNumber: 3114, projectStatus: 'Backlog', openBlockedBy: [3235], openPr: crPr }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 },
    );
    assert.deepEqual(blockedIdempotent.effects, []);

    // Merge Queue & active in-flight run still take precedence over openBlockedBy.
    const mqWhileBlocked = reconcileIssue(
      makeSnap({
        issueNumber: 3114,
        projectStatus: 'In progress',
        openBlockedBy: [3235],
        openPr: makePr({ inMergeQueue: true }),
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 },
    );
    assert.equal(mqWhileBlocked.desiredStatus, 'In review');
    assert.equal(mqWhileBlocked.reason, 'pr-in-merge-queue');

    const activeWhileBlocked = reconcileIssue(
      makeSnap({
        issueNumber: 3114,
        projectStatus: 'In progress',
        openBlockedBy: [3235],
        openPr: crPr,
        comments: [
          dispatchComment(
            { target: 'worker', issue: 3114, attempt: 1, model_tier: 'primary', idempotency_key: 'worker:3114:1' },
            T0 - 60_000,
          ),
        ],
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 },
    );
    assert.equal(activeWhileBlocked.desiredStatus, 'In progress');
    assert.equal(activeWhileBlocked.reason, 'active-run-in-flight');
    assert.deepEqual(activeWhileBlocked.effects, []);

    // 2. CRUCIAL PAIR CHECK: when the last open blocker closes (openBlockedBy: []), parents WITH an open PR
    //    auto-dispatch cleanly with reason='unblocked' across CR, failing CI, conflict (ignoring 5m cooldown),
    //    clean/pending PR after pm.done(prereqs), AND even with pre-blocker failures at cap (preserving slowUsed!).
    const unblockCases = [
      [
        'CR open PR in In review + prior 4x identical + slowUsed',
        {
          issueNumber: 3114,
          projectStatus: 'In review',
          openBlockedBy: [],
          openPr: crPr,
          comments: fourIdenticalWithSlowComments,
        },
      ],
      [
        'CI-failing open PR parked in Backlog',
        {
          issueNumber: 2020,
          projectStatus: 'Backlog',
          openBlockedBy: [],
          openPr: failingCiPr,
          comments: fourIdenticalWithSlowComments,
        },
      ],
      [
        'CONFLICTING open PR within 5m conflict cooldown',
        {
          issueNumber: 3085,
          projectStatus: 'Backlog',
          openBlockedBy: [],
          openPr: conflictingPr,
          comments: [
            dispatchComment(
              {
                target: 'worker',
                issue: 3085,
                attempt: 1,
                model_tier: 'primary',
                reason: 'merge-conflict',
                idempotency_key: 'worker:3085:1',
              },
              T0 - 60_000,
            ),
            reportComment(
              { event: 'worker.pr_opened', issue: 3085, attempt: 1, pr: 3085, idempotency_key: 'worker:3085:1' },
              T0 - 30_000,
            ),
          ],
        },
      ],
      [
        'Clean/pending open PR after pm.done(prereqs:[3257])',
        {
          issueNumber: 2020,
          projectStatus: 'Backlog',
          openBlockedBy: [],
          openPr: makePr({ prNumber: 3170, headRef: 'agent/issue-2020', headSha: SHA(20) }),
          comments: [
            dispatchComment(
              { target: 'pm', issue: 2020, mode: 'decompose', idempotency_key: 'pm:decompose:2020:3:1' },
              T0 - 600_000,
            ),
            reportComment(
              { event: 'pm.done', issue: 2020, prereqs: [3257], idempotency_key: 'pm:decompose:2020:3:1' },
              T0 - 540_000,
            ),
          ],
        },
      ],
    ];
    for (const [label, snapOverrides] of unblockCases) {
      const res = reconcileIssue(makeSnap(snapOverrides), {
        trigger: 'blocker.closed',
        killSwitch: false,
        nowMs: T0,
      });
      assert.equal(res.desiredStatus, 'In progress', `${label}: must move to In progress on unblock`);
      assert.equal(res.haltedReason, undefined, `${label}: must NOT halt on unblock`);
      const wFx = res.effects.find((e) => e.kind === 'dispatch-worker');
      assert.ok(wFx, `${label}: must dispatch worker on unblock`);
      assert.equal(wFx.modelTier, 'primary', `${label}: unblock must launch primary tier`);
      assert.equal(wFx.reason, 'unblocked', `${label}: unblock must tag reason='unblocked'`);
    }

    // Verify fresh-cycle reset + L-113 slowUsed preservation after unblocked dispatch on open PR!
    const afterUnblockPrComments = [
      ...fourIdenticalWithSlowComments,
      dispatchComment(
        {
          target: 'worker',
          issue: 3114,
          attempt: 5,
          model_tier: 'primary',
          reason: 'unblocked',
          idempotency_key: 'worker:3114:5',
        },
        T0,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 3114,
          attempt: 5,
          stage: 'agent',
          signature: 'new-post-unblock-sig',
          idempotency_key: 'worker:3114:5',
        },
        T0 + 10_000,
      ),
    ];
    const tlAfterUnblock = parseIssueTimeline(afterUnblockPrComments, crPr.reviews, T0 + 20_000);
    assert.equal(tlAfterUnblock.slowUsed, true, 'L-113: slowUsed must persist across unblocked open-PR cycle');
    assert.equal(tlAfterUnblock.substantiveFailures, 1, 'unblocked dispatch must start fresh substantive counter');
    assert.equal(tlAfterUnblock.consecutiveIdenticalFailures, 1);
    assert.equal(tlAfterUnblock.changesRequestedShas.length, 0, 'unblocked dispatch must advance CR cutoff');

    // Cron fallback: parked Backlog open-PR parent after pm.done(prereqs) whose blocker was removed (no blocker.closed)
    const cronUnblockedPmPr = reconcileIssue(
      makeSnap({
        issueNumber: 2020,
        projectStatus: 'Backlog',
        openBlockedBy: [],
        openPr: makePr({ prNumber: 3170, headRef: 'agent/issue-2020', headSha: SHA(20) }),
        comments: [
          dispatchComment(
            { target: 'pm', issue: 2020, mode: 'decompose', idempotency_key: 'pm:decompose:2020:3:1' },
            T0 - 600_000,
          ),
          reportComment(
            { event: 'pm.done', issue: 2020, prereqs: [3257], idempotency_key: 'pm:decompose:2020:3:1' },
            T0 - 540_000,
          ),
        ],
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 },
    );
    assert.equal(cronUnblockedPmPr.desiredStatus, 'In progress');
    assert.equal(
      cronUnblockedPmPr.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'unblocked'),
      true,
      'cron must wake parked Backlog open-PR parent after pm.done(prereqs) once blockers clear',
    );

    // Already-approved green clean PR unblocks directly to In review + dispatch-review (auto-merge) (not worker)!
    const approvedUnblocked = reconcileIssue(
      makeSnap({ issueNumber: 3090, projectStatus: 'Backlog', openBlockedBy: [], openPr: approvedGreenPr }),
      { trigger: 'blocker.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(approvedUnblocked.desiredStatus, 'In review');
    assert.equal(
      approvedUnblocked.effects.some((e) => e.kind === 'dispatch-review' && e.mode === 'auto-merge'),
      true,
      'approved green unblocked PR must dispatch auto-merge review-recheck',
    );
    assert.equal(
      approvedUnblocked.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    // Kill-switch ON during blocker.closed on open PR defers via deferred-pr-fix(unblocked) + Ready,
    // stays Ready on intervening killSwitch=true cron, and dispatches unblocked on first killSwitch=false cron!
    const ksUnblockOnPr = reconcileIssue(
      makeSnap({ issueNumber: 3114, projectStatus: 'Backlog', openBlockedBy: [], openPr: makePr() }),
      { trigger: 'blocker.closed', killSwitch: true, nowMs: T0 },
    );
    assert.equal(ksUnblockOnPr.desiredStatus, 'Ready');
    assert.equal(ksUnblockOnPr.reason, 'unblocked-kill-switch');
    const ksMarkerFx = ksUnblockOnPr.effects.find((e) => e.kind === 'post-comment');
    assert.ok(ksMarkerFx && ksMarkerFx.body.includes('"reason":"unblocked"'));
    const ksComments = [{ authorLogin: BOT_LOGINS.bridge, body: ksMarkerFx.body, createdAtMs: T0 }];
    assert.deepEqual(
      reconcileIssue(
        makeSnap({
          issueNumber: 3114,
          projectStatus: 'Ready',
          openBlockedBy: [],
          openPr: makePr(),
          comments: ksComments,
        }),
        { trigger: 'cron', killSwitch: true, nowMs: T0 + 60_000 },
      ).effects,
      [],
    );
    const ksResumedOnPr = reconcileIssue(
      makeSnap({
        issueNumber: 3114,
        projectStatus: 'Ready',
        openBlockedBy: [],
        openPr: makePr(),
        comments: ksComments,
      }),
      { trigger: 'cron', killSwitch: false, nowMs: T0 + 120_000 },
    );
    assert.equal(ksResumedOnPr.desiredStatus, 'In progress');
    assert.equal(
      ksResumedOnPr.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'unblocked'),
      true,
    );

    // Anti-duplicate guard: retried blocker.closed AFTER unblocked worker already pushed worker.pr_opened
    // and moved to In review (with clean pending checks) emits 0 duplicate worker dispatches!
    const retryAfterUnblockPrOpened = reconcileIssue(
      makeSnap({
        issueNumber: 3114,
        projectStatus: 'In review',
        openBlockedBy: [],
        openPr: makePr({
          checkRuns: [{ id: 1, name: BRIDGE_CONFIG.llmReviewCheckName, status: 'in_progress', conclusion: null }],
        }),
        comments: [
          dispatchComment(
            {
              target: 'worker',
              issue: 3114,
              attempt: 5,
              model_tier: 'primary',
              reason: 'unblocked',
              idempotency_key: 'worker:3114:5',
            },
            T0 - 60_000,
          ),
          reportComment(
            { event: 'worker.pr_opened', issue: 3114, attempt: 5, pr: 501, idempotency_key: 'worker:3114:5' },
            T0 - 10_000,
          ),
        ],
      }),
      { trigger: 'blocker.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(retryAfterUnblockPrOpened.desiredStatus, 'In review');
    assert.deepEqual(retryAfterUnblockPrOpened.effects, []);

    // Halted needs-owner parent with open PR stays halted on blocker.closed!
    const haltedPrUnblock = reconcileIssue(
      makeSnap({
        issueNumber: 3114,
        projectStatus: 'Backlog',
        hasNeedsOwnerLabel: true,
        openBlockedBy: [],
        openPr: crPr,
      }),
      { trigger: 'blocker.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(haltedPrUnblock.desiredStatus, 'Backlog');
    assert.deepEqual(haltedPrUnblock.effects, []);

    // No-PR blocked parent with pre-blocker failures at cap also auto-resumes on blocker.closed (primary, unblocked).
    const noPrPriorCapUnblock = reconcileIssue(
      makeSnap({
        issueNumber: 3115,
        projectStatus: 'Backlog',
        openBlockedBy: [],
        openPr: null,
        comments: fourIdenticalWithSlowComments,
      }),
      { trigger: 'blocker.closed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(noPrPriorCapUnblock.desiredStatus, 'In progress');
    assert.equal(
      noPrPriorCapUnblock.effects.some(
        (e) => e.kind === 'dispatch-worker' && e.modelTier === 'primary' && e.reason === 'unblocked',
      ),
      true,
    );
  });

  const makePrePrSlowOpenComments = () => [
    ...[1, 2, 3].flatMap((i) => [
      dispatchComment(
        { target: 'worker', issue: 3254, attempt: i, model_tier: 'primary', idempotency_key: `worker:3254:${i}` },
        T0 - (40 - i) * 60_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 3254,
          attempt: i,
          stage: 'judge',
          signature: '65d03e6609342f42',
          idempotency_key: `worker:3254:${i}`,
        },
        T0 - (40 - i) * 60_000 + 5_000,
      ),
    ]),
    dispatchComment(
      { target: 'pm', issue: 3254, mode: 'decompose', idempotency_key: 'pm:decompose:3254:3:1' },
      T0 - 35 * 60_000,
    ),
    reportComment(
      { event: 'pm.done', issue: 3254, prereqs: [], idempotency_key: 'pm:decompose:3254:3:1' },
      T0 - 34 * 60_000,
    ),
    dispatchComment(
      { target: 'worker', issue: 3254, attempt: 4, model_tier: 'primary', idempotency_key: 'worker:3254:4' },
      T0 - 30 * 60_000,
    ),
    reportComment(
      {
        event: 'worker.failed',
        issue: 3254,
        attempt: 4,
        stage: 'judge',
        signature: '65d03e6609342f42',
        idempotency_key: 'worker:3254:4',
      },
      T0 - 29 * 60_000,
    ),
    dispatchComment(
      {
        target: 'worker',
        issue: 3254,
        attempt: 5,
        model_tier: 'slow',
        reason: 'worker-slow',
        idempotency_key: 'worker:3254:5',
      },
      T0 - 25 * 60_000,
    ),
    reportComment(
      { event: 'worker.pr_opened', issue: 3254, attempt: 5, pr: 3264, idempotency_key: 'worker:3254:5' },
      T0 - 20 * 60_000,
    ),
  ];

  it('resets consecutiveIdenticalFailures and lastFailureSignature on worker.pr_opened so first CI flake (#3254) or first CR (#3173) dispatches instead of insta-halting', () => {
    const prePrAndSlowOpenComments = makePrePrSlowOpenComments();
    const tl = parseIssueTimeline(prePrAndSlowOpenComments, [], T0);
    assert.equal(tl.consecutiveIdenticalFailures, 0, 'worker.pr_opened must reset consecutiveIdenticalFailures');
    assert.equal(tl.lastFailureSignature, null, 'worker.pr_opened must clear stale lastFailureSignature');
    assert.equal(tl.substantiveFailures, 4, 'worker.pr_opened must preserve cumulative substantiveFailures');
    assert.equal(tl.slowUsed, true, 'L-113: worker.pr_opened must preserve slowUsed');

    // 1. Single CI flake on APPROVED worker-slow PR #3264 must dispatch a fix worker, NOT insta-halt!
    const ciFlakePr = makePr({
      prNumber: 3264,
      headRef: 'agent/issue-3254',
      headSha: SHA(64),
      reviews: [
        { authorLogin: BOT_LOGINS.review, state: 'APPROVED', commitOid: SHA(64), submittedAtMs: T0 - 10 * 60_000 },
      ],
      checkRuns: [
        { id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' },
        { id: 2, name: 'E2E Flake Suite', status: 'completed', conclusion: 'failure' },
      ],
    });
    const ciFlakeRes = reconcileIssue(
      makeSnap({
        issueNumber: 3254,
        projectStatus: 'In review',
        openPr: ciFlakePr,
        comments: prePrAndSlowOpenComments,
      }),
      { trigger: 'check_suite', killSwitch: false, nowMs: T0 },
    );
    assert.equal(ciFlakeRes.haltedReason, undefined, 'first CI failure after worker.pr_opened must NOT halt');
    assert.equal(ciFlakeRes.desiredStatus, 'In progress');
    const ciFixFx = ciFlakeRes.effects.find((e) => e.kind === 'dispatch-worker');
    assert.ok(ciFixFx, 'first CI failure after worker.pr_opened must dispatch a fix worker');
    assert.equal(ciFixFx.attempt, 6);
    assert.equal(ciFixFx.modelTier, 'primary');
    assert.equal(ciFixFx.reason, `ci-failure:${SHA(64).slice(0, 12)}`);

    // 2. First CHANGES_REQUESTED (crShas=1, #3173 scenario) on worker-slow PR must dispatch review-sendback, NOT halt!
    const firstCrPr = makePr({
      prNumber: 3262,
      headRef: 'agent/issue-3254',
      headSha: SHA(62),
      reviews: [
        {
          authorLogin: BOT_LOGINS.review,
          state: 'CHANGES_REQUESTED',
          commitOid: SHA(62),
          submittedAtMs: T0 - 5 * 60_000,
        },
      ],
      checkRuns: [{ id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' }],
    });
    const firstCrRes = reconcileIssue(
      makeSnap({
        issueNumber: 3254,
        projectStatus: 'In review',
        openPr: firstCrPr,
        comments: prePrAndSlowOpenComments,
      }),
      { trigger: 'review.changes_requested', killSwitch: false, nowMs: T0 },
    );
    assert.equal(firstCrRes.haltedReason, undefined, 'first CHANGES_REQUESTED after worker.pr_opened must NOT halt');
    assert.equal(firstCrRes.desiredStatus, 'In progress');
    const crFixFx = firstCrRes.effects.find((e) => e.kind === 'dispatch-worker');
    assert.ok(crFixFx, 'first CHANGES_REQUESTED after worker.pr_opened must dispatch review-sendback worker');
    assert.equal(crFixFx.attempt, 6);
    assert.equal(crFixFx.modelTier, 'primary');
    assert.equal(crFixFx.reason, `review-sendback:${SHA(62)}`);
  });

  it('breaks consecutive identical streaks on interleaved worker.failed -> worker.pr_opened -> worker.failed while still enforcing substantive_cap (12)', () => {
    const interleavedComments = [];
    let attempt = 0;
    // 4 cycles of [worker.failed(same sig), worker.pr_opened]: each successful PR update breaks the
    // consecutive streak so consecutiveIdenticalFailures never reaches 4 (max 1), while cumulative
    // substantiveFailures accumulates accurately.
    for (let cycle = 1; cycle <= 4; cycle++) {
      attempt++;
      interleavedComments.push(
        dispatchComment(
          { target: 'worker', issue: 3254, attempt, model_tier: 'primary', idempotency_key: `worker:3254:${attempt}` },
          T0 - (80 - attempt) * 60_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 3254,
            attempt,
            stage: 'judge',
            signature: 'interleaved-same-sig',
            idempotency_key: `worker:3254:${attempt}`,
          },
          T0 - (80 - attempt) * 60_000 + 5_000,
        ),
      );
      if (cycle < 4) {
        attempt++;
        interleavedComments.push(
          dispatchComment(
            {
              target: 'worker',
              issue: 3254,
              attempt,
              model_tier: 'primary',
              idempotency_key: `worker:3254:${attempt}`,
            },
            T0 - (80 - attempt) * 60_000,
          ),
          reportComment(
            { event: 'worker.pr_opened', issue: 3254, attempt, pr: 3264, idempotency_key: `worker:3254:${attempt}` },
            T0 - (80 - attempt) * 60_000 + 5_000,
          ),
        );
      }
    }
    const midTl = parseIssueTimeline(interleavedComments, [], T0);
    assert.equal(midTl.consecutiveIdenticalFailures, 1, 'interleaved worker.pr_opened must reset consecutive streak');
    assert.equal(midTl.substantiveFailures, 4, 'cumulative substantiveFailures must still increment on every failure');
    const midRes = reconcileIssue(
      makeSnap({
        issueNumber: 3254,
        projectStatus: 'In progress',
        openPr: makePr({ prNumber: 3264, headRef: 'agent/issue-3254', headSha: SHA(70) }),
        comments: interleavedComments,
      }),
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      midRes.haltedReason,
      undefined,
      'interleaved failures with intervening worker.pr_opened must not halt at 4',
    );
    assert.equal(
      midRes.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'primary'),
      true,
      'interleaved failures must continue on primary rather than escalating identical_failure',
    );

    // Extending the interleaved pattern to maxSubstantiveFailures (12) still escalates to slow, then halts substantive_cap!
    const capComments = [...interleavedComments];
    for (let cycle = 5; cycle <= FSM_THRESHOLDS.maxSubstantiveFailures; cycle++) {
      attempt++;
      capComments.push(
        dispatchComment(
          { target: 'worker', issue: 3254, attempt, model_tier: 'primary', idempotency_key: `worker:3254:${attempt}` },
          T0 - (80 - attempt) * 60_000,
        ),
        reportComment(
          { event: 'worker.pr_opened', issue: 3254, attempt, pr: 3264, idempotency_key: `worker:3254:${attempt}` },
          T0 - (80 - attempt) * 60_000 + 5_000,
        ),
      );
      attempt++;
      capComments.push(
        dispatchComment(
          { target: 'worker', issue: 3254, attempt, model_tier: 'primary', idempotency_key: `worker:3254:${attempt}` },
          T0 - (80 - attempt) * 60_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 3254,
            attempt,
            stage: 'judge',
            signature: 'interleaved-same-sig',
            idempotency_key: `worker:3254:${attempt}`,
          },
          T0 - (80 - attempt) * 60_000 + 5_000,
        ),
      );
    }
    const slowCapRes = reconcileIssue(
      makeSnap({
        issueNumber: 3254,
        projectStatus: 'In progress',
        openPr: makePr({ prNumber: 3264, headRef: 'agent/issue-3254', headSha: SHA(71) }),
        comments: capComments,
      }),
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      slowCapRes.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow'),
      true,
      'interleaved pattern must still escalate to slow at maxSubstantiveFailures (12)',
    );
    attempt++;
    const haltedCapComments = [
      ...capComments,
      dispatchComment(
        { target: 'worker', issue: 3254, attempt, model_tier: 'slow', idempotency_key: `worker:3254:${attempt}` },
        T0 - 60_000,
      ),
      reportComment(
        {
          event: 'worker.failed',
          issue: 3254,
          attempt,
          stage: 'judge',
          signature: 'interleaved-same-sig',
          idempotency_key: `worker:3254:${attempt}`,
        },
        T0 - 5_000,
      ),
    ];
    const capHaltRes = reconcileIssue(
      makeSnap({
        issueNumber: 3254,
        projectStatus: 'In progress',
        openPr: makePr({ prNumber: 3264, headRef: 'agent/issue-3254', headSha: SHA(71) }),
        comments: haltedCapComments,
      }),
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assertFullHaltEffects(capHaltRes, 'substantive_cap');
  });

  it('still halts genuine post-PR identical failure loops (4x consecutive worker.failed and 4x same-SHA ci-failure)', () => {
    const prePrAndSlowOpenComments = makePrePrSlowOpenComments();
    const ciFlakePr = makePr({
      prNumber: 3264,
      headRef: 'agent/issue-3254',
      headSha: SHA(64),
      checkRuns: [
        { id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' },
        { id: 2, name: 'E2E Flake Suite', status: 'completed', conclusion: 'failure' },
      ],
    });

    // 1. 4 genuine consecutive identical worker.failed reports AFTER worker.pr_opened MUST halt identical_failure.
    const fourPostPrIdenticalComments = [
      ...prePrAndSlowOpenComments,
      ...[6, 7, 8, 9].flatMap((a) => [
        dispatchComment(
          {
            target: 'worker',
            issue: 3254,
            attempt: a,
            model_tier: 'primary',
            reason: `ci-failure:${SHA(64).slice(0, 12)}`,
            idempotency_key: `worker:3254:${a}`,
          },
          T0 - (18 - a) * 60_000,
        ),
        reportComment(
          {
            event: 'worker.failed',
            issue: 3254,
            attempt: a,
            stage: 'judge',
            signature: 'post-pr-loop-sig',
            idempotency_key: `worker:3254:${a}`,
          },
          T0 - (18 - a) * 60_000 + 5_000,
        ),
      ]),
    ];
    const postPrLoopHalt = reconcileIssue(
      makeSnap({
        issueNumber: 3254,
        projectStatus: 'In progress',
        openPr: ciFlakePr,
        comments: fourPostPrIdenticalComments,
      }),
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assertFullHaltEffects(postPrLoopHalt, 'identical_failure');

    // 2. 4x same-SHA ci-failure:<sha12> dispatches (even with worker.pr_opened on the same SHA) MUST halt
    //    identical_failure via ciSameShaAttempts and report ciReasonKey (not stale pre-PR signature).
    const fourSameShaCiComments = [
      ...prePrAndSlowOpenComments,
      ...[6, 7, 8, 9].flatMap((a) => [
        dispatchComment(
          {
            target: 'worker',
            issue: 3254,
            attempt: a,
            model_tier: 'primary',
            reason: `ci-failure:${SHA(64).slice(0, 12)}`,
            idempotency_key: `worker:3254:${a}`,
          },
          T0 - (18 - a) * 60_000,
        ),
        reportComment(
          {
            event: 'worker.pr_opened',
            issue: 3254,
            attempt: a,
            pr: 3264,
            idempotency_key: `worker:3254:${a}`,
          },
          T0 - (18 - a) * 60_000 + 5_000,
        ),
      ]),
    ];
    const sameShaCiHalt = reconcileIssue(
      makeSnap({
        issueNumber: 3254,
        projectStatus: 'In review',
        openPr: ciFlakePr,
        comments: fourSameShaCiComments,
      }),
      { trigger: 'check_suite', killSwitch: false, nowMs: T0 },
    );
    assertFullHaltEffects(sameShaCiHalt, 'identical_failure');
    const haltCommentFx = sameShaCiHalt.effects.find((e) => e.kind === 'post-comment');
    assert.ok(
      haltCommentFx && haltCommentFx.body.includes(`ci-failure:${SHA(64).slice(0, 12)}`),
      'same-SHA CI halt detail must report ciReasonKey rather than stale pre-PR signature',
    );
  });
});
