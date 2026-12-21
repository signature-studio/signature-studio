import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FSM_THRESHOLDS } from '../../pm-work/project-bridge/src/config.ts';
import {
  createInitialIssueRecord,
  normalizeFailureSignature,
  transition,
} from '../../pm-work/project-bridge/src/state-machine.ts';

const T0 = 1_765_000_000_000;
const SHA = (i) => String(i).padStart(40, 'a');

describe('FSM state-machine.ts', () => {
  it('issue.opened launches trusted unblocked Task, parks blocked or untrusted issues', () => {
    const ok = transition(
      null,
      101,
      {
        type: 'issue.opened',
        isTask: true,
        authorTrusted: true,
        blockedBy: [],
        nodeId: 'I_101',
        killSwitch: false,
      },
      T0,
    );
    assert.equal(ok.next.state, 'Running');
    assert.equal(ok.next.attemptCount, 1);
    assert.equal(ok.next.leaseExpiresAt, T0 + FSM_THRESHOLDS.leaseMs);
    assert.equal(
      ok.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'primary'),
      true,
    );
    assert.equal(
      ok.effects.some((e) => e.kind === 'set-project-status' && e.status === 'In progress'),
      true,
    );

    const paused = transition(
      null,
      102,
      { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: true },
      T0,
    );
    assert.equal(paused.next.state, 'Ready');
    assert.equal(
      paused.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    const blocked = transition(
      null,
      103,
      {
        type: 'issue.opened',
        isTask: true,
        authorTrusted: true,
        blockedBy: [50],
        killSwitch: false,
      },
      T0,
    );
    assert.equal(blocked.next.state, 'Backlog');
    assert.deepEqual(blocked.next.blockedBy, [50]);
    assert.equal(
      blocked.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    const untrusted = transition(
      null,
      104,
      {
        type: 'issue.opened',
        isTask: true,
        authorTrusted: false,
        blockedBy: [],
        killSwitch: false,
      },
      T0,
    );
    assert.equal(untrusted.next.state, 'Backlog');
    assert.equal(untrusted.effects.length, 0);

    const nonTask = transition(
      null,
      105,
      {
        type: 'issue.opened',
        isTask: false,
        authorTrusted: true,
        blockedBy: [],
        killSwitch: false,
      },
      T0,
    );
    assert.equal(nonTask.next.state, 'Backlog');
    assert.equal(nonTask.effects.length, 0);
  });

  it('worker.failed infra does NOT increment substantiveFailures and schedules retry alarm', () => {
    const running = transition(
      null,
      200,
      { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
      T0,
    ).next;
    const res = transition(
      running,
      200,
      { type: 'worker.failed', stage: 'infra', summary: 'runner lost', killSwitch: false },
      T0 + 5_000,
    );
    assert.equal(res.next.state, 'Ready');
    assert.equal(res.next.substantiveFailures, 0);
    assert.equal(res.next.consecutiveIdenticalFailures, 0);
    assert.equal(res.next.modelTier, 'primary');
    assert.equal(
      res.effects.some(
        (e) => e.kind === 'schedule-retry-alarm' && e.runAt === T0 + 5_000 + FSM_THRESHOLDS.infraRetryBackoffMs,
      ),
      true,
    );
  });

  it('identical-failure cap at 4 escalates ONCE to slow (L-113), then halts cleanly on 5th', () => {
    let rec = transition(
      null,
      201,
      { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
      T0,
    ).next;

    // Normalize equivalent signatures across timestamps/SHAs/line numbers
    const s1 = normalizeFailureSignature('error at 2026-12-17T10:00:00Z sha deadbeef123 src/a.rs:42:5 123ms');
    const s2 = normalizeFailureSignature('error at 2026-12-17T11:22:33Z sha cafebabe456 src/a.rs:99:1 888ms');
    assert.equal(s1, s2);

    // Failures 1..3: #3 triggers decompose
    for (let i = 1; i <= 3; i++) {
      const step = transition(
        rec,
        201,
        {
          type: 'worker.failed',
          stage: 'judge',
          summary: `compile err sha ${SHA(i)}`,
          killSwitch: false,
        },
        T0 + i * 1000,
      );
      rec = step.next;
      assert.equal(rec.consecutiveIdenticalFailures, i);
      if (i === 3) {
        assert.equal(
          step.effects.some((e) => e.kind === 'dispatch-pm' && e.mode === 'decompose'),
          true,
        );
        assert.equal(rec.decomposeRequestCount, 1);
      }
    }

    // Failure 4: escalates ONCE to slow (L-113)
    const f4 = transition(
      rec,
      201,
      {
        type: 'worker.failed',
        stage: 'judge',
        summary: `compile err sha ${SHA(4)}`,
        killSwitch: false,
      },
      T0 + 4000,
    );
    assert.equal(f4.next.state, 'Running');
    assert.equal(f4.next.modelTier, 'slow_used');
    assert.equal(
      f4.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow'),
      true,
    );

    // Failure 5: slow already used -> transitions cleanly to Halted
    const f5 = transition(
      f4.next,
      201,
      {
        type: 'worker.failed',
        stage: 'judge',
        summary: `compile err sha ${SHA(5)}`,
        killSwitch: false,
      },
      T0 + 5000,
    );
    assert.equal(f5.next.state, 'Halted');
    assert.equal(f5.next.haltedReason, 'identical_failure');
    assert.equal(
      f5.effects.some((e) => e.kind === 'set-project-status' && e.status === 'Backlog'),
      true,
    );
    assert.equal(
      f5.effects.some((e) => e.kind === 'add-label' && e.label === 'needs-owner'),
      true,
    );
    assert.equal(
      f5.effects.some((e) => e.kind === 'post-comment'),
      true,
    );
  });

  it('substantive cap at 12 (distinct errors) escalates slow once, then halts; decompose capped at 3', () => {
    let rec = transition(
      null,
      202,
      { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
      T0,
    ).next;

    for (let i = 1; i <= 11; i++) {
      const step = transition(
        rec,
        202,
        {
          type: 'worker.failed',
          stage: 'agent',
          summary: `distinct-error-kind-${String.fromCharCode(64 + i)}`,
          killSwitch: false,
        },
        T0 + i * 1000,
      );
      rec = step.next;
      assert.equal(rec.state, 'Running');
    }
    assert.equal(rec.decomposeRequestCount, 3);
    assert.equal(rec.substantiveFailures, 11);

    // 12th substantive failure -> single-shot slow escalation
    const f12 = transition(
      rec,
      202,
      {
        type: 'worker.failed',
        stage: 'open-pr',
        summary: 'distinct-error-kind-L',
        killSwitch: false,
      },
      T0 + 12_000,
    );
    assert.equal(f12.next.state, 'Running');
    assert.equal(f12.next.modelTier, 'slow_used');
    assert.equal(
      f12.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow'),
      true,
    );

    // 13th substantive failure -> Halted (substantive_cap)
    const f13 = transition(
      f12.next,
      202,
      {
        type: 'worker.failed',
        stage: 'diff-review',
        summary: 'distinct-error-kind-M',
        killSwitch: false,
      },
      T0 + 13_000,
    );
    assert.equal(f13.next.state, 'Halted');
    assert.equal(f13.next.haltedReason, 'substantive_cap');
  });

  it('review.changes_requested deduplicates SHAs and halts on CR ping-pong cap (10 distinct SHAs)', () => {
    let rec = transition(
      null,
      203,
      { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
      T0,
    ).next;

    for (let i = 1; i <= 9; i++) {
      rec = transition(rec, 203, { type: 'worker.pr_opened', prNumber: 500, headSha: SHA(i) }, T0 + i * 100).next;
      assert.equal(rec.state, 'InReview');
      const cr = transition(
        rec,
        203,
        { type: 'review.changes_requested', headSha: SHA(i), killSwitch: false },
        T0 + i * 100 + 10,
      );
      assert.equal(cr.next.state, 'Running');
      assert.equal(cr.next.changesRequestedShas.length, i);
      rec = cr.next;
    }

    // Stale attempt-less pull_request webhook for already-CR'd SHA(9) while Running is ignored,
    // as is a stale-attempt report; a matching current-attempt report reaches InReview cleanly.
    const stalePrWhileRunning = transition(
      rec,
      203,
      { type: 'worker.pr_opened', prNumber: 500, headSha: SHA(9) },
      T0 + 2000,
    );
    assert.equal(stalePrWhileRunning.next.state, 'Running');
    assert.equal(stalePrWhileRunning.effects.length, 0);

    const staleAttemptReport = transition(
      rec,
      203,
      { type: 'worker.pr_opened', prNumber: 500, headSha: SHA(9), attempt: rec.attemptCount - 1 },
      T0 + 2005,
    );
    assert.equal(staleAttemptReport.next.state, 'Running');
    assert.equal(staleAttemptReport.effects.length, 0);

    // Duplicate SHA is ignored; stale SHA (different from activePrSha) is also ignored
    rec = transition(
      rec,
      203,
      { type: 'worker.pr_opened', prNumber: 500, headSha: SHA(9), attempt: rec.attemptCount },
      T0 + 2008,
    ).next;
    assert.equal(rec.state, 'InReview');
    const dup = transition(
      rec,
      203,
      { type: 'review.changes_requested', headSha: SHA(9), killSwitch: false },
      T0 + 2010,
    );
    assert.equal(dup.effects.length, 0);
    assert.equal(dup.next.state, 'InReview');

    const staleCr = transition(
      rec,
      203,
      { type: 'review.changes_requested', headSha: SHA(99), killSwitch: false },
      T0 + 2020,
    );
    assert.equal(staleCr.effects.length, 0);
    assert.equal(staleCr.next.state, 'InReview');
    assert.equal(staleCr.next.changesRequestedShas.includes(SHA(99)), false);

    // 10th distinct SHA escalates once to slow
    rec = transition(rec, 203, { type: 'worker.pr_opened', prNumber: 500, headSha: SHA(10) }, T0 + 3000).next;
    const cr10 = transition(
      rec,
      203,
      { type: 'review.changes_requested', headSha: SHA(10), killSwitch: false },
      T0 + 3010,
    );
    assert.equal(cr10.next.state, 'Running');
    assert.equal(cr10.next.modelTier, 'slow_used');
    assert.equal(
      cr10.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow'),
      true,
    );

    // 11th distinct SHA halts cleanly and clears activePrNumber so trusted operator reset works!
    rec = transition(cr10.next, 203, { type: 'worker.pr_opened', prNumber: 500, headSha: SHA(11) }, T0 + 4000).next;
    const cr11 = transition(
      rec,
      203,
      { type: 'review.changes_requested', headSha: SHA(11), killSwitch: false },
      T0 + 4010,
    );
    assert.equal(cr11.next.state, 'Halted');
    assert.equal(cr11.next.haltedReason, 'cr_pingpong');
    assert.equal(cr11.next.activePrNumber, null);
    assert.equal(cr11.next.activePrSha, null);

    // Operator reset and project.moved_to_ready both succeed on InReview-halted issue
    const resetAfterCrHalt = transition(
      cr11.next,
      203,
      { type: 'operator.reset', senderTrusted: true, killSwitch: false },
      T0 + 4020,
    );
    assert.equal(resetAfterCrHalt.next.state, 'Running');
    assert.equal(
      resetAfterCrHalt.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'operator-reset'),
      true,
    );
    const movedReadyAfterCrHalt = transition(
      cr11.next,
      203,
      { type: 'project.moved_to_ready', senderTrusted: true, killSwitch: false },
      T0 + 4030,
    );
    assert.equal(movedReadyAfterCrHalt.next.state, 'Running');
  });

  it('cron.lease_expired recovers >180m ghost runs, increments substantiveFailures, never wakes Halted', () => {
    const running = transition(
      null,
      204,
      { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
      T0,
    ).next;

    // Still within 180m window -> no-op
    const early = transition(
      running,
      204,
      { type: 'cron.lease_expired', killSwitch: false },
      T0 + FSM_THRESHOLDS.staleRecoveryMs,
    );
    assert.equal(early.effects.length, 0);

    // Past >180m -> recovers and increments substantiveFailures
    const stale = transition(
      running,
      204,
      { type: 'cron.lease_expired', killSwitch: false },
      T0 + FSM_THRESHOLDS.staleRecoveryMs + 1,
    );
    assert.equal(stale.next.state, 'Running');
    assert.equal(stale.next.substantiveFailures, 1);
    assert.equal(
      stale.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'stale-lease-recovery'),
      true,
    );

    // Halted issue is never restarted by cron
    const halted = {
      ...running,
      state: 'Halted',
      haltedReason: 'identical_failure',
      leaseExpiresAt: T0,
    };
    const cronHalted = transition(halted, 204, { type: 'cron.lease_expired', killSwitch: false }, T0 + 999_999_999);
    assert.equal(cronHalted.next.state, 'Halted');
    assert.equal(cronHalted.effects.length, 0);
  });

  it('trusted operator reset and blocker unblock resume halted/blocked tasks; untrusted ignored', () => {
    const halted = {
      ...createInitialIssueRecord(205, { isTask: true, authorTrusted: true }, T0),
      state: 'Halted',
      substantiveFailures: 12,
      consecutiveIdenticalFailures: 4,
      changesRequestedShas: [SHA(1)],
      decomposeRequestCount: 3,
      modelTier: 'slow_used',
      haltedReason: 'identical_failure',
    };

    const untrusted = transition(
      halted,
      205,
      { type: 'operator.reset', senderTrusted: false, killSwitch: false },
      T0 + 100,
    );
    assert.equal(untrusted.next.state, 'Halted');
    assert.equal(untrusted.effects.length, 0);

    const reset = transition(halted, 205, { type: 'operator.reset', senderTrusted: true, killSwitch: false }, T0 + 200);
    assert.equal(reset.next.state, 'Running');
    assert.equal(reset.next.substantiveFailures, 0);
    assert.equal(reset.next.consecutiveIdenticalFailures, 0);
    assert.equal(reset.next.changesRequestedShas.length, 0);
    assert.equal(reset.next.modelTier, 'primary');
    assert.equal(reset.next.haltedReason, null);

    // L-111: project.moved_to_ready and operator.reset reject untrusted author, non-Task, or open active PR
    for (const badRec of [
      createInitialIssueRecord(207, { isTask: true, authorTrusted: false }, T0),
      createInitialIssueRecord(208, { isTask: false, authorTrusted: true }, T0),
      { ...createInitialIssueRecord(209, { isTask: true, authorTrusted: true }, T0), activePrNumber: 999 },
    ]) {
      const m = transition(
        badRec,
        badRec.issueNumber,
        { type: 'project.moved_to_ready', senderTrusted: true, killSwitch: false },
        T0 + 10,
      );
      assert.equal(m.effects.length, 0);
      const r = transition(
        badRec,
        badRec.issueNumber,
        { type: 'operator.reset', senderTrusted: true, killSwitch: false },
        T0 + 10,
      );
      assert.equal(r.effects.length, 0);
    }

    // Blocker unblock (fail-closed unless live needs-owner absence is verified)
    const blocked = createInitialIssueRecord(206, { isTask: true, authorTrusted: true, blockedBy: [10, 20] }, T0);
    const b1 = transition(
      blocked,
      206,
      {
        type: 'blocker.closed',
        blockerNumber: 10,
        fromNativeBlocking: false,
        hasNeedsOwnerLabel: false,
        killSwitch: false,
      },
      T0 + 10,
    );
    assert.equal(b1.next.state, 'Backlog');
    assert.deepEqual(b1.next.blockedBy, [20]);
    // Without live label verification (hasNeedsOwnerLabel omitted) or with needs-owner=true, Backlog stays held fail-closed
    const b2Unverified = transition(
      b1.next,
      206,
      { type: 'blocker.closed', blockerNumber: 20, fromNativeBlocking: false, killSwitch: false },
      T0 + 15,
    );
    assert.equal(b2Unverified.next.state, 'Backlog');
    assert.equal(b2Unverified.effects.length, 0);
    const b2NeedsOwner = transition(
      b1.next,
      206,
      {
        type: 'blocker.closed',
        blockerNumber: 20,
        fromNativeBlocking: false,
        hasNeedsOwnerLabel: true,
        killSwitch: false,
      },
      T0 + 16,
    );
    assert.equal(b2NeedsOwner.next.state, 'Backlog');
    assert.equal(b2NeedsOwner.effects.length, 0);
    const b2 = transition(
      b1.next,
      206,
      {
        type: 'blocker.closed',
        blockerNumber: 20,
        fromNativeBlocking: false,
        hasNeedsOwnerLabel: false,
        killSwitch: false,
      },
      T0 + 20,
    );
    assert.equal(b2.next.state, 'Running');
    assert.deepEqual(b2.next.blockedBy, []);
  });

  it('issue.closed enforces HRN-03: replenish ONLY on completed + Task + trusted author', () => {
    const trustedTask = createInitialIssueRecord(300, { isTask: true, authorTrusted: true }, T0);
    const completed = transition(
      trustedTask,
      300,
      { type: 'issue.closed', stateReason: 'completed', killSwitch: false },
      T0 + 10,
    );
    assert.equal(completed.next.state, 'Done');
    assert.equal(
      completed.effects.some((e) => e.kind === 'dispatch-pm' && e.mode === 'replenish'),
      true,
    );
    assert.equal(
      completed.effects.some((e) => e.kind === 'unblock-dependents' && e.closedIssue === 300),
      true,
    );

    // not_planned -> NO replenish
    const notPlanned = transition(
      trustedTask,
      300,
      { type: 'issue.closed', stateReason: 'not_planned', killSwitch: false },
      T0 + 10,
    );
    assert.equal(notPlanned.next.state, 'Done');
    assert.equal(
      notPlanned.effects.some((e) => e.kind === 'dispatch-pm'),
      false,
    );

    // untrusted author -> NO replenish
    const untrusted = createInitialIssueRecord(301, { isTask: true, authorTrusted: false }, T0);
    const closedUntrusted = transition(
      untrusted,
      301,
      { type: 'issue.closed', stateReason: 'completed', killSwitch: false },
      T0 + 10,
    );
    assert.equal(
      closedUntrusted.effects.some((e) => e.kind === 'dispatch-pm'),
      false,
    );

    // non-Task -> NO replenish
    const nonTask = createInitialIssueRecord(302, { isTask: false, authorTrusted: true }, T0);
    const closedNonTask = transition(
      nonTask,
      302,
      { type: 'issue.closed', stateReason: 'completed', killSwitch: false },
      T0 + 10,
    );
    assert.equal(
      closedNonTask.effects.some((e) => e.kind === 'dispatch-pm'),
      false,
    );
  });

  it('ci.failed, pr.dequeued, review.approved, pr.closed_unmerged, and pm.decomposed obey guards', () => {
    const inReview = {
      ...createInitialIssueRecord(400, { isTask: true, authorTrusted: true }, T0),
      state: 'InReview',
      activePrNumber: 900,
      activePrSha: SHA(1),
    };

    // Non-blocking Auto-Merge Gate failure ignored
    const ignCi = transition(
      inReview,
      400,
      { type: 'ci.failed', headSha: SHA(1), checkName: 'Auto-Merge Gate', killSwitch: false },
      T0,
    );
    assert.equal(ignCi.effects.length, 0);

    // Real CI failure launches worker
    const realCi = transition(
      inReview,
      400,
      { type: 'ci.failed', headSha: SHA(1), checkName: 'Merge Gate (app-ci)', killSwitch: false },
      T0,
    );
    assert.equal(realCi.next.state, 'Running');
    assert.equal(realCi.next.substantiveFailures, 1);

    // Manual dequeue ignored; 1st clean+green+approved dequeue emits auto-merge-recheck (MAX_MQ_RECHECK_PER_SHA=1);
    // 2nd dequeue on same SHA or dirty conflict escalates to merge-conflict worker launch
    const manualDq = transition(inReview, 400, { type: 'pr.dequeued', reason: 'MANUAL', killSwitch: false }, T0);
    assert.equal(manualDq.effects.length, 0);
    const firstCleanDq = transition(
      inReview,
      400,
      {
        type: 'pr.dequeued',
        reason: 'MERGE_CONFLICT',
        headSha: SHA(1),
        dirty: false,
        allRequiredGreen: true,
        pmApproved: true,
        priorMqRecheckCount: 0,
        killSwitch: false,
      },
      T0,
    );
    assert.equal(firstCleanDq.next.state, 'InReview');
    assert.equal(
      firstCleanDq.effects.some((e) => e.kind === 'dispatch-review' && e.mode === 'auto-merge-recheck'),
      true,
    );
    const secondDq = transition(
      inReview,
      400,
      {
        type: 'pr.dequeued',
        reason: 'MERGE_CONFLICT',
        headSha: SHA(1),
        dirty: false,
        allRequiredGreen: true,
        pmApproved: true,
        priorMqRecheckCount: 1,
        killSwitch: false,
      },
      T0,
    );
    assert.equal(secondDq.next.state, 'Running');
    assert.equal(
      secondDq.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'merge-conflict'),
      true,
    );
    const dirtyDq = transition(
      inReview,
      400,
      { type: 'pr.dequeued', reason: 'MERGE_CONFLICT', headSha: SHA(1), dirty: true, killSwitch: false },
      T0,
    );
    assert.equal(dirtyDq.next.state, 'Running');

    // review.approved emits auto-merge-recheck
    const approved = transition(
      inReview,
      400,
      { type: 'review.approved', headSha: SHA(1), allRequiredGreen: true, killSwitch: false },
      T0,
    );
    assert.equal(
      approved.effects.some((e) => e.kind === 'dispatch-review' && e.mode === 'auto-merge-recheck'),
      true,
    );

    // pr.closed_unmerged clears PR and re-launches
    const closedPr = transition(inReview, 400, { type: 'pr.closed_unmerged', issueOpen: true, killSwitch: false }, T0);
    assert.equal(closedPr.next.activePrNumber, null);
    assert.equal(closedPr.next.state, 'Running');

    // pm.decomposed moves to Backlog with prereqs and clears stale activePrNumber/activePrSha so blocker.closed & operator.reset work
    const dec = transition(inReview, 400, { type: 'pm.decomposed', prereqNumbers: [401, 402], killSwitch: false }, T0);
    assert.equal(dec.next.state, 'Backlog');
    assert.deepEqual(dec.next.blockedBy, [401, 402]);
    assert.equal(dec.next.pmDecomposedCount, 1);
    assert.equal(dec.next.activePrNumber, null);
    assert.equal(dec.next.activePrSha, null);

    // #2649/#2450/#2516 regression: pm.done(prereqs) clears activePrNumber so closing the sole prereq launches a worker
    const decDone = transition(
      { ...inReview, state: 'Running', lastInfraSignature: 'runner', consecutiveInfraFailures: 2 },
      400,
      { type: 'pm.done', prereqNumbers: [405], killSwitch: false },
      T0 + 5,
    );
    assert.equal(decDone.next.state, 'Backlog');
    assert.equal(decDone.next.activePrNumber, null);
    assert.equal(decDone.next.activePrSha, null);
    assert.equal(decDone.next.lastInfraSignature, null);
    assert.equal(decDone.next.consecutiveInfraFailures, 0);
    const unblockedAfterDecompose = transition(
      decDone.next,
      400,
      {
        type: 'blocker.closed',
        blockerNumber: 405,
        liveOpenBlockedBy: [],
        fromNativeBlocking: true,
        hasNeedsOwnerLabel: false,
        killSwitch: false,
      },
      T0 + 8,
    );
    assert.equal(unblockedAfterDecompose.next.state, 'Running');
    assert.equal(
      unblockedAfterDecompose.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'unblocked'),
      true,
    );

    const runningForPm = {
      ...createInitialIssueRecord(401, { isTask: true, authorTrusted: true }, T0),
      state: 'Running',
    };
    const decPaused = transition(
      runningForPm,
      401,
      { type: 'pm.decomposed', prereqNumbers: [], killSwitch: true },
      T0 + 10,
    );
    assert.equal(decPaused.next.state, 'Ready');
    assert.equal(
      decPaused.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );
  });

  it('issue.typed never relaunches Done/Halted or downgrades active issues; issue.reopened restarts Done cleanly', () => {
    const doneRec = {
      ...createInitialIssueRecord(601, { isTask: true, authorTrusted: true }, T0),
      state: 'Done',
      substantiveFailures: 5,
    };
    const typedDone = transition(
      doneRec,
      601,
      { type: 'issue.typed', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
      T0 + 100,
    );
    assert.equal(typedDone.next.state, 'Done');
    assert.equal(typedDone.effects.length, 0);

    const haltedRec = {
      ...createInitialIssueRecord(602, { isTask: true, authorTrusted: true }, T0),
      state: 'Halted',
      haltedReason: 'needs_owner',
    };
    const typedHalted = transition(
      haltedRec,
      602,
      { type: 'issue.typed', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
      T0 + 100,
    );
    assert.equal(typedHalted.next.state, 'Halted');
    assert.equal(typedHalted.effects.length, 0);

    const runningRec = {
      ...createInitialIssueRecord(603, { isTask: true, authorTrusted: true }, T0),
      state: 'Running',
    };
    const nonTaskTypedRunning = transition(
      runningRec,
      603,
      { type: 'issue.typed', isTask: false, authorTrusted: false, blockedBy: [], killSwitch: false },
      T0 + 100,
    );
    assert.equal(nonTaskTypedRunning.next.state, 'Running');
    assert.equal(nonTaskTypedRunning.effects.length, 0);

    // Reopening a Done issue resets cycle counters and relaunches when trusted & unblocked
    const reopenedDone = transition(
      doneRec,
      601,
      { type: 'issue.reopened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
      T0 + 200,
    );
    assert.equal(reopenedDone.next.state, 'Running');
    assert.equal(reopenedDone.next.substantiveFailures, 0);
    assert.equal(
      reopenedDone.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'reopened'),
      true,
    );
  });

  it('operator.sendback strictly obeys HARNESS_V3 §2/§3 (InReview/Running only; never wakes Backlog or Halted)', () => {
    const blockedBacklog = createInitialIssueRecord(501, { isTask: true, authorTrusted: true, blockedBy: [10] }, T0);
    const rBlocked = transition(
      blockedBacklog,
      501,
      { type: 'operator.sendback', senderTrusted: true, killSwitch: false },
      T0,
    );
    assert.equal(rBlocked.next.state, 'Backlog');
    assert.equal(rBlocked.effects.length, 0);

    const haltedNeedsOwner = {
      ...createInitialIssueRecord(502, { isTask: true, authorTrusted: true }, T0),
      state: 'Halted',
      haltedReason: 'needs_owner',
    };
    const rHalted = transition(
      haltedNeedsOwner,
      502,
      { type: 'operator.sendback', senderTrusted: true, killSwitch: false },
      T0,
    );
    assert.equal(rHalted.next.state, 'Halted');
    assert.equal(rHalted.next.haltedReason, 'needs_owner');
    assert.equal(rHalted.effects.length, 0);

    const readyUnblocked = {
      ...createInitialIssueRecord(503, { isTask: true, authorTrusted: true }, T0),
      state: 'Ready',
    };
    const rReady = transition(
      readyUnblocked,
      503,
      { type: 'operator.sendback', senderTrusted: true, killSwitch: false },
      T0,
    );
    assert.equal(rReady.next.state, 'Ready');
    assert.equal(rReady.effects.length, 0);

    const inReview = {
      ...createInitialIssueRecord(504, { isTask: true, authorTrusted: true }, T0),
      state: 'InReview',
      activePrNumber: 905,
      activePrSha: SHA(2),
    };
    const rInReview = transition(
      inReview,
      504,
      { type: 'operator.sendback', senderTrusted: true, killSwitch: false },
      T0,
    );
    assert.equal(rInReview.next.state, 'Running');
    assert.equal(
      rInReview.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'operator-sendback'),
      true,
    );

    // Running with active unexpired lease -> rejected (no duplicate concurrent worker launch!)
    const runningInFlight = {
      ...createInitialIssueRecord(505, { isTask: true, authorTrusted: true }, T0),
      state: 'Running',
      leaseExpiresAt: T0 + FSM_THRESHOLDS.leaseMs,
    };
    const rInFlight = transition(
      runningInFlight,
      505,
      { type: 'operator.sendback', senderTrusted: true, killSwitch: false },
      T0 + 10_000,
    );
    assert.equal(rInFlight.next.state, 'Running');
    assert.equal(rInFlight.effects.length, 0);

    // Running after lease expires -> allowed to relaunch via operator.sendback
    const rExpiredLease = transition(
      runningInFlight,
      505,
      { type: 'operator.sendback', senderTrusted: true, killSwitch: false },
      T0 + FSM_THRESHOLDS.leaseMs + 1,
    );
    assert.equal(rExpiredLease.next.state, 'Running');
    assert.equal(
      rExpiredLease.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'operator-sendback'),
      true,
    );

    // Untrusted sender rejected even in InReview
    const rUntrusted = transition(
      inReview,
      504,
      { type: 'operator.sendback', senderTrusted: false, killSwitch: false },
      T0,
    );
    assert.equal(rUntrusted.next.state, 'InReview');
    assert.equal(rUntrusted.effects.length, 0);
  });

  it('pr.dequeued with killSwitch:true keeps clean InReview PR in InReview; worker.pr_opened rejects Halted/Backlog/Ready/Done', () => {
    const inReview = {
      ...createInitialIssueRecord(701, { isTask: true, authorTrusted: true }, T0),
      state: 'InReview',
      activePrNumber: 910,
      activePrSha: SHA(3),
    };

    const cleanKsDq = transition(
      inReview,
      701,
      {
        type: 'pr.dequeued',
        reason: 'MERGE_CONFLICT',
        headSha: SHA(3),
        dirty: false,
        allRequiredGreen: true,
        pmApproved: true,
        priorMqRecheckCount: 0,
        killSwitch: true,
      },
      T0 + 50,
    );
    assert.equal(cleanKsDq.next.state, 'InReview');
    assert.equal(
      cleanKsDq.effects.some((e) => e.kind === 'defer-review-recheck' && e.prNumber === 910 && e.headSha === SHA(3)),
      true,
    );
    assert.equal(
      cleanKsDq.effects.some((e) => e.kind === 'dispatch-worker' || e.kind === 'dispatch-review'),
      false,
    );

    // L-119: review.approved and check_suite.succeeded under killSwitch also emit defer-review-recheck
    const ksApproved = transition(
      inReview,
      701,
      { type: 'review.approved', headSha: SHA(3), allRequiredGreen: true, killSwitch: true },
      T0 + 55,
    );
    assert.equal(ksApproved.next.state, 'InReview');
    assert.equal(
      ksApproved.effects.some((e) => e.kind === 'defer-review-recheck' && e.prNumber === 910),
      true,
    );
    const ksCheck = transition(
      inReview,
      701,
      { type: 'check_suite.succeeded', headSha: SHA(3), allRequiredGreen: true, pmApproved: true, killSwitch: true },
      T0 + 56,
    );
    assert.equal(ksCheck.next.state, 'InReview');
    assert.equal(
      ksCheck.effects.some((e) => e.kind === 'defer-review-recheck' && e.prNumber === 910),
      true,
    );

    // Cooldown-suppressed clean pr.dequeued and review.approved defer via defer-review-recheck instead of dropping!
    const cooldownCleanDq = transition(
      inReview,
      701,
      {
        type: 'pr.dequeued',
        reason: 'MERGE_CONFLICT',
        headSha: SHA(3),
        dirty: false,
        allRequiredGreen: true,
        pmApproved: true,
        priorMqRecheckCount: 0,
        suppressDispatch: true,
        killSwitch: false,
      },
      T0 + 57,
    );
    assert.equal(cooldownCleanDq.next.state, 'InReview');
    assert.equal(
      cooldownCleanDq.effects.some(
        (e) =>
          e.kind === 'defer-review-recheck' &&
          e.prNumber === 910 &&
          e.notBefore === T0 + 57 + FSM_THRESHOLDS.autoMergeRecheckCooldownMs,
      ),
      true,
    );
    const cooldownApproved = transition(
      inReview,
      701,
      { type: 'review.approved', headSha: SHA(3), allRequiredGreen: true, suppressDispatch: true, killSwitch: false },
      T0 + 57,
    );
    assert.equal(cooldownApproved.next.state, 'InReview');
    assert.equal(
      cooldownApproved.effects.some(
        (e) => e.kind === 'defer-review-recheck' && e.notBefore === T0 + 57 + FSM_THRESHOLDS.autoMergeRecheckCooldownMs,
      ),
      true,
    );

    // Dirty pr.dequeued with suppressDispatch=true parks in Ready instead of dropping transition
    const dirtyCooldownDq = transition(
      inReview,
      701,
      {
        type: 'pr.dequeued',
        reason: 'MERGE_CONFLICT',
        headSha: SHA(3),
        dirty: true,
        suppressDispatch: true,
        killSwitch: false,
      },
      T0 + 58,
    );
    assert.equal(dirtyCooldownDq.next.state, 'Ready');
    assert.equal(
      dirtyCooldownDq.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    const dirtyKsDq = transition(
      inReview,
      701,
      {
        type: 'pr.dequeued',
        reason: 'MERGE_CONFLICT',
        headSha: SHA(3),
        dirty: true,
        killSwitch: true,
      },
      T0 + 60,
    );
    assert.equal(dirtyKsDq.next.state, 'Ready');

    for (const [label, rec] of [
      [
        'Halted',
        {
          ...createInitialIssueRecord(702, { isTask: true, authorTrusted: true }, T0),
          state: 'Halted',
          haltedReason: 'cr_pingpong',
          activePrNumber: 911,
        },
      ],
      ['Backlog', createInitialIssueRecord(703, { isTask: true, authorTrusted: true }, T0)],
      ['Ready', { ...createInitialIssueRecord(704, { isTask: true, authorTrusted: true }, T0), state: 'Ready' }],
      ['Done', { ...createInitialIssueRecord(705, { isTask: true, authorTrusted: true }, T0), state: 'Done' }],
      ['InReview-different-PR', { ...inReview, activePrNumber: 910 }],
    ]) {
      const res = transition(rec, rec.issueNumber, { type: 'worker.pr_opened', prNumber: 999, headSha: SHA(4) }, T0);
      assert.equal(res.next.state, rec.state, `${label} must stay ${rec.state}`);
      assert.equal(res.effects.length, 0, `${label} must emit 0 effects`);
    }

    const samePrRefresh = transition(
      inReview,
      701,
      { type: 'worker.pr_opened', prNumber: 910, headSha: SHA(5) },
      T0 + 100,
    );
    assert.equal(samePrRefresh.next.state, 'InReview');
    assert.equal(samePrRefresh.next.activePrSha, SHA(5));
  });

  it('Bug A: @oc-bridge reset followed by second pm:decompose uses monotonic attemptCount in idempotencyKey', () => {
    let rec = transition(
      null,
      2233,
      { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
      T0,
    ).next;

    // Cycle 1: 3 distinct substantive failures -> first decompose at attemptCount=3
    let firstDecomposeFx = null;
    for (let i = 1; i <= 3; i++) {
      const step = transition(
        rec,
        2233,
        {
          type: 'worker.failed',
          stage: 'judge',
          summary: `cycle1-err-${i}`,
          attempt: rec.attemptCount,
          killSwitch: false,
        },
        T0 + i * 1000,
      );
      rec = step.next;
      if (i === 3) firstDecomposeFx = step.effects.find((e) => e.kind === 'dispatch-pm');
    }
    assert.equal(firstDecomposeFx?.mode, 'decompose');
    assert.equal(firstDecomposeFx?.idempotencyKey, 'pm:decompose:2233:3:1');

    // PM completes with no prereqs -> relaunches attempt 4, then halt and @oc-bridge reset
    rec = transition(rec, 2233, { type: 'pm.done', prereqNumbers: [], killSwitch: false }, T0 + 4000).next;
    assert.equal(rec.attemptCount, 4);
    const halted = { ...rec, state: 'Halted', haltedReason: 'identical_failure', activePrNumber: null };
    rec = transition(halted, 2233, { type: 'operator.reset', senderTrusted: true, killSwitch: false }, T0 + 5000).next;
    assert.equal(rec.attemptCount, 5);
    assert.equal(rec.decomposeRequestCount, 0);

    // Cycle 2: 3 distinct substantive failures -> second decompose MUST have a distinct monotonic idempotencyKey!
    let secondDecomposeFx = null;
    for (let i = 1; i <= 3; i++) {
      const step = transition(
        rec,
        2233,
        {
          type: 'worker.failed',
          stage: 'judge',
          summary: `cycle2-err-${i}`,
          attempt: rec.attemptCount,
          killSwitch: false,
        },
        T0 + 5000 + i * 1000,
      );
      rec = step.next;
      if (i === 3) secondDecomposeFx = step.effects.find((e) => e.kind === 'dispatch-pm');
    }
    assert.equal(secondDecomposeFx?.mode, 'decompose');
    assert.equal(secondDecomposeFx?.idempotencyKey, 'pm:decompose:2233:7:1');
    assert.notEqual(secondDecomposeFx?.idempotencyKey, firstDecomposeFx?.idempotencyKey);
  });

  it('Bug B: rejects stale worker.pr_opened / pull_request during Running and processes current-attempt worker.failed in InReview', () => {
    // Exact #2381/#2387 race: attempt 2 opens PR -> oc-pm requests changes -> attempt 3 Running -> late attempt 2 worker.pr_opened arrives
    let rec = transition(
      null,
      2381,
      { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
      T0,
    ).next;
    rec = transition(
      rec,
      2381,
      { type: 'worker.failed', stage: 'judge', summary: '27cbfc59796f87fc', attempt: 1, killSwitch: false },
      T0 + 1000,
    ).next;
    assert.equal(rec.attemptCount, 2);

    rec = transition(rec, 2381, { type: 'worker.pr_opened', prNumber: 2399, headSha: SHA(2) }, T0 + 2000).next;
    assert.equal(rec.state, 'InReview');

    rec = transition(
      rec,
      2381,
      { type: 'review.changes_requested', headSha: SHA(2), killSwitch: false },
      T0 + 3000,
    ).next;
    assert.equal(rec.state, 'Running');
    assert.equal(rec.attemptCount, 3);
    assert.ok(rec.leaseExpiresAt !== null);

    // Late worker.pr_opened report from attempt 2 MUST be ignored (never clobbers attempt 3 back to InReview!)
    const lateReport = transition(
      rec,
      2381,
      { type: 'worker.pr_opened', prNumber: 2399, headSha: null, attempt: 2 },
      T0 + 3100,
    );
    assert.equal(lateReport.next.state, 'Running');
    assert.equal(lateReport.next.leaseExpiresAt, rec.leaseExpiresAt);
    assert.equal(lateReport.effects.length, 0);

    // Late pull_request webhook on already-active SHA(2) while Running MUST also be ignored
    const stalePrWebhook = transition(
      rec,
      2381,
      { type: 'worker.pr_opened', prNumber: 2399, headSha: SHA(2) },
      T0 + 3200,
    );
    assert.equal(stalePrWebhook.next.state, 'Running');
    assert.equal(stalePrWebhook.effects.length, 0);

    // Attempt 3 fails at judge -> retries cleanly to attempt 4
    const attempt3Fail = transition(
      rec,
      2381,
      { type: 'worker.failed', stage: 'judge', summary: '27cbfc59796f87fc', attempt: 3, killSwitch: false },
      T0 + 4000,
    );
    assert.equal(attempt3Fail.next.state, 'Running');
    assert.equal(attempt3Fail.next.attemptCount, 4);
    assert.equal(
      attempt3Fail.effects.some((e) => e.kind === 'dispatch-worker' && e.attempt === 4),
      true,
    );

    // Defense-in-depth: if attempt 4 ALREADY moved to InReview (e.g. open-pr pushed SHA(4) and then diff-review failed),
    // worker.failed with matching attempt=4 MUST transition cleanly instead of stranding as an InReview orphan!
    const inReviewAttempt4 = transition(
      attempt3Fail.next,
      2381,
      { type: 'worker.pr_opened', prNumber: 2399, headSha: SHA(4) },
      T0 + 5000,
    ).next;
    assert.equal(inReviewAttempt4.state, 'InReview');
    assert.equal(inReviewAttempt4.attemptCount, 4);

    // Stale attempt 3 failure in InReview is ignored; omitted attempt in InReview is also ignored
    const staleFailInReview = transition(
      inReviewAttempt4,
      2381,
      { type: 'worker.failed', stage: 'judge', summary: 'stale', attempt: 3, killSwitch: false },
      T0 + 5100,
    );
    assert.equal(staleFailInReview.next.state, 'InReview');
    assert.equal(staleFailInReview.effects.length, 0);

    const noAttemptFailInReview = transition(
      inReviewAttempt4,
      2381,
      { type: 'worker.failed', stage: 'diff-review', summary: 'no-attempt', killSwitch: false },
      T0 + 5200,
    );
    assert.equal(noAttemptFailInReview.next.state, 'InReview');
    assert.equal(noAttemptFailInReview.effects.length, 0);

    // Matching attempt 4 infra failure in InReview moves to Ready (with Ready status + retry alarm, zero substantive count)
    const matchingInfraInReview = transition(
      inReviewAttempt4,
      2381,
      { type: 'worker.failed', stage: 'infra', summary: 'runner-lost', attempt: 4, killSwitch: false },
      T0 + 5250,
    );
    assert.equal(matchingInfraInReview.next.state, 'Ready');
    assert.equal(matchingInfraInReview.next.substantiveFailures, inReviewAttempt4.substantiveFailures);
    assert.equal(
      matchingInfraInReview.effects.some((e) => e.kind === 'set-project-status' && e.status === 'Ready'),
      true,
    );
    assert.equal(
      matchingInfraInReview.effects.some(
        (e) => e.kind === 'schedule-retry-alarm' && e.runAt === T0 + 5250 + FSM_THRESHOLDS.infraRetryBackoffMs,
      ),
      true,
    );

    // Matching attempt 4 failure in InReview triggers decompose (3rd substantive failure) AND moves status to In progress!
    const matchingFailInReview = transition(
      inReviewAttempt4,
      2381,
      { type: 'worker.failed', stage: 'diff-review', summary: 'diff-review-fail', attempt: 4, killSwitch: false },
      T0 + 5300,
    );
    assert.equal(matchingFailInReview.next.state, 'Running');
    assert.equal(
      matchingFailInReview.effects.some((e) => e.kind === 'set-project-status' && e.status === 'In progress'),
      true,
    );
    assert.equal(
      matchingFailInReview.effects.some((e) => e.kind === 'dispatch-pm' && e.mode === 'decompose'),
      true,
    );
  });

  it('Bug 1 (#1453): live blocker.closed auto-resets former-Halted tasks without needs-owner while keeping needs-owner halted and preserving monotonic attemptCount & slow_used (L-113)', () => {
    const haltedSlowUsed = {
      ...createInitialIssueRecord(2338, { isTask: true, authorTrusted: true, blockedBy: [] }, T0),
      state: 'Halted',
      attemptCount: 10,
      substantiveFailures: 8,
      lastFailureSignature: '3fd915b0b3e754d1',
      consecutiveIdenticalFailures: 4,
      changesRequestedShas: [SHA(1), SHA(2)],
      decomposeRequestCount: 2,
      modelTier: 'slow_used',
      haltedReason: 'identical_failure',
    };

    // 1. Halted WITH needs-owner label stays strictly Halted (even when haltedReason !== needs_owner and 0 blockers remain)
    const stillNeedsOwner = transition(
      haltedSlowUsed,
      2338,
      {
        type: 'blocker.closed',
        blockerNumber: 2520,
        liveOpenBlockedBy: [],
        fromNativeBlocking: true,
        hasNeedsOwnerLabel: true,
        isTask: true,
        authorTrusted: true,
        nodeId: 'I_2338',
        killSwitch: false,
      },
      T0 + 1000,
    );
    assert.equal(stillNeedsOwner.next.state, 'Halted');
    assert.equal(stillNeedsOwner.next.haltedReason, 'identical_failure');
    assert.equal(stillNeedsOwner.next.attemptCount, 10);
    assert.equal(stillNeedsOwner.effects.length, 0);

    // 1b. Fail-closed: Halted (identical_failure) with NO live label verification (hasNeedsOwnerLabel omitted,
    //     e.g., GraphQL outage or body-only blocker) MUST stay strictly Halted!
    const unverifiedHalted = transition(
      { ...haltedSlowUsed, blockedBy: [2520] },
      2338,
      { type: 'blocker.closed', blockerNumber: 2520, fromNativeBlocking: false, killSwitch: false },
      T0 + 1500,
    );
    assert.equal(unverifiedHalted.next.state, 'Halted');
    assert.equal(unverifiedHalted.next.haltedReason, 'identical_failure');
    assert.deepEqual(unverifiedHalted.next.blockedBy, []);
    assert.equal(unverifiedHalted.effects.length, 0);

    // 2. Halted WITHOUT needs-owner but with another open blocker remains Halted and syncs blockedBy
    const stillBlocked = transition(
      haltedSlowUsed,
      2338,
      {
        type: 'blocker.closed',
        blockerNumber: 2520,
        liveOpenBlockedBy: [2519],
        fromNativeBlocking: true,
        hasNeedsOwnerLabel: false,
        isTask: true,
        authorTrusted: true,
        nodeId: 'I_2338',
        killSwitch: false,
      },
      T0 + 2000,
    );
    assert.equal(stillBlocked.next.state, 'Halted');
    assert.deepEqual(stillBlocked.next.blockedBy, [2519]);
    assert.equal(stillBlocked.effects.length, 0);

    // 3. Last blocker closes on former-Halted task WITHOUT needs-owner (even with stale blockedBy=[] in DO):
    //    resets cycle counters, keeps monotonic attemptCount (10 -> 11) and slow_used (L-113), dispatches primary worker!
    const unblocked = transition(
      haltedSlowUsed,
      2338,
      {
        type: 'blocker.closed',
        blockerNumber: 2520,
        liveOpenBlockedBy: [],
        fromNativeBlocking: true,
        hasNeedsOwnerLabel: false,
        isTask: true,
        authorTrusted: true,
        nodeId: 'I_2338',
        killSwitch: false,
      },
      T0 + 3000,
    );
    assert.equal(unblocked.next.state, 'Running');
    assert.equal(unblocked.next.attemptCount, 11);
    assert.equal(unblocked.next.substantiveFailures, 0);
    assert.equal(unblocked.next.consecutiveIdenticalFailures, 0);
    assert.equal(unblocked.next.lastFailureSignature, null);
    assert.deepEqual(unblocked.next.changesRequestedShas, []);
    assert.equal(unblocked.next.decomposeRequestCount, 0);
    assert.equal(unblocked.next.haltedReason, null);
    assert.deepEqual(unblocked.next.blockedBy, []);
    assert.equal(unblocked.next.modelTier, 'slow_used');
    const dispatchFx = unblocked.effects.find((e) => e.kind === 'dispatch-worker');
    assert.ok(dispatchFx);
    assert.equal(dispatchFx.attempt, 11);
    assert.equal(dispatchFx.modelTier, 'primary');
    assert.equal(dispatchFx.reason, 'unblocked-retry');

    // Subsequent 4 identical failures halt directly without burning a 2nd slow escalation (L-113)
    let cur = unblocked.next;
    for (let i = 1; i <= 4; i++) {
      const step = transition(
        cur,
        2338,
        {
          type: 'worker.failed',
          stage: 'judge',
          summary: 'same-err-after-unblock',
          attempt: cur.attemptCount,
          killSwitch: false,
        },
        T0 + 3000 + i * 1000,
      );
      cur = step.next;
      assert.equal(
        step.effects.some((e) => e.kind === 'dispatch-worker' && e.modelTier === 'slow'),
        false,
        `attempt ${i} must never re-escalate to slow after slow_used`,
      );
    }
    assert.equal(cur.state, 'Halted');
    assert.equal(cur.haltedReason, 'identical_failure');

    // 4. Former haltedReason='needs_owner' with needs-owner label cleared by operator also auto-resets & parks Ready under killSwitch
    const formerNeedsOwner = { ...haltedSlowUsed, haltedReason: 'needs_owner' };
    const ksReady = transition(
      formerNeedsOwner,
      2338,
      {
        type: 'blocker.closed',
        blockerNumber: 2520,
        liveOpenBlockedBy: [],
        fromNativeBlocking: true,
        hasNeedsOwnerLabel: false,
        isTask: true,
        authorTrusted: true,
        killSwitch: true,
      },
      T0 + 9000,
    );
    assert.equal(ksReady.next.state, 'Ready');
    assert.equal(ksReady.next.haltedReason, null);
    assert.equal(ksReady.next.modelTier, 'slow_used');
    assert.equal(ksReady.next.attemptCount, 10);
    assert.equal(
      ksReady.effects.some((e) => e.kind === 'set-project-status' && e.status === 'Ready'),
      true,
    );
    assert.equal(
      ksReady.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    // 5. Mixed body-text + native blockers: closing native blocker #200 MUST preserve SQL body-text blocker #100
    //    unless GitHub/DO confirms #100 is closed in liveClosedBlockedBy!
    const mixedBlocked = createInitialIssueRecord(2340, { isTask: true, authorTrusted: true, blockedBy: [100] }, T0);
    const keepBodyBlocker = transition(
      mixedBlocked,
      2340,
      {
        type: 'blocker.closed',
        blockerNumber: 200,
        liveOpenBlockedBy: [],
        liveClosedBlockedBy: [200],
        fromNativeBlocking: true,
        hasNeedsOwnerLabel: false,
        isTask: true,
        authorTrusted: true,
        killSwitch: false,
      },
      T0 + 9500,
    );
    assert.equal(keepBodyBlocker.next.state, 'Backlog');
    assert.deepEqual(keepBodyBlocker.next.blockedBy, [100]);
    assert.equal(keepBodyBlocker.effects.length, 0);

    const dropConfirmedClosed = transition(
      mixedBlocked,
      2340,
      {
        type: 'blocker.closed',
        blockerNumber: 200,
        liveOpenBlockedBy: [],
        liveClosedBlockedBy: [100, 200],
        fromNativeBlocking: true,
        hasNeedsOwnerLabel: false,
        isTask: true,
        authorTrusted: true,
        killSwitch: false,
      },
      T0 + 9600,
    );
    assert.equal(dropConfirmedClosed.next.state, 'Running');
    assert.deepEqual(dropConfirmedClosed.next.blockedBy, []);
  });

  it('pr.enqueued and blocker.closed/open-pr live MQ guards park in InReview without launching workers', () => {
    const sha = 'b'.repeat(40);
    const queuedPr = { prNumber: 2297, headSha: sha };

    // 1. pr.enqueued moves Backlog/Ready/Running -> InReview, clears lease/infra streak, stays idempotent in InReview
    const running = {
      ...transition(
        null,
        2252,
        { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
        T0,
      ).next,
      lastInfraSignature: 'runner-lost',
      consecutiveInfraFailures: 3,
    };
    const enq1 = transition(running, 2252, { type: 'pr.enqueued', prNumber: 2297, headSha: sha }, T0 + 1000);
    assert.equal(enq1.next.state, 'InReview');
    assert.equal(enq1.next.activePrNumber, 2297);
    assert.equal(enq1.next.activePrSha, sha);
    assert.equal(enq1.next.leaseExpiresAt, null);
    assert.equal(enq1.next.lastInfraSignature, null);
    assert.equal(enq1.next.consecutiveInfraFailures, 0);
    assert.equal(
      enq1.effects.some((e) => e.kind === 'set-project-status' && e.status === 'In review'),
      true,
    );
    const enq2 = transition(enq1.next, 2252, { type: 'pr.enqueued', prNumber: 2297, headSha: sha }, T0 + 2000);
    assert.equal(enq2.next.state, 'InReview');
    assert.equal(enq2.effects.length, 0);

    // Done, Halted, unknown (unseeded -> authorTrusted=false), untrusted, and non-Task ignore pr.enqueued (L-111)
    const doneRec = { ...enq1.next, state: 'Done' };
    assert.equal(
      transition(doneRec, 2252, { type: 'pr.enqueued', prNumber: 2297, headSha: sha }, T0 + 2500).next.state,
      'Done',
    );
    const haltedRec = { ...running, state: 'Halted', haltedReason: 'needs_owner', activePrNumber: null };
    assert.equal(
      transition(haltedRec, 2252, { type: 'pr.enqueued', prNumber: 2297, headSha: sha }, T0 + 2600).next.state,
      'Halted',
    );
    const unknownEnq = transition(null, 2299, { type: 'pr.enqueued', prNumber: 2297, headSha: sha }, T0 + 2700);
    assert.equal(unknownEnq.next.state, 'Backlog');
    assert.equal(unknownEnq.next.authorTrusted, false);
    assert.equal(unknownEnq.effects.length, 0);
    const untrustedRec = createInitialIssueRecord(2298, { isTask: true, authorTrusted: false }, T0);
    const untrustedEnq = transition(
      untrustedRec,
      2298,
      { type: 'pr.enqueued', prNumber: 2297, headSha: sha },
      T0 + 2800,
    );
    assert.equal(untrustedEnq.next.state, 'Backlog');
    assert.equal(untrustedEnq.effects.length, 0);
    const nonTaskRec = createInitialIssueRecord(2297, { isTask: false, authorTrusted: true }, T0);
    const nonTaskEnq = transition(nonTaskRec, 2297, { type: 'pr.enqueued', prNumber: 2297, headSha: sha }, T0 + 2900);
    assert.equal(nonTaskEnq.next.state, 'Backlog');
    assert.equal(nonTaskEnq.effects.length, 0);

    // Still-blocked Backlog dependent with queuedPr stays Backlog until all blockers close
    const multiBlocked = createInitialIssueRecord(
      2252,
      { isTask: true, authorTrusted: true, blockedBy: [2200, 2201] },
      T0,
    );
    const stillBlockedQueued = transition(
      multiBlocked,
      2252,
      {
        type: 'blocker.closed',
        blockerNumber: 2200,
        liveOpenBlockedBy: [2201],
        fromNativeBlocking: true,
        hasNeedsOwnerLabel: false,
        isTask: true,
        authorTrusted: true,
        queuedPr,
        killSwitch: false,
      },
      T0 + 2950,
    );
    assert.equal(stillBlockedQueued.next.state, 'Backlog');
    assert.deepEqual(stillBlockedQueued.next.blockedBy, [2201]);
    assert.equal(stillBlockedQueued.effects.length, 0);

    // 2. blocker.closed with live queuedPr parks Backlog or unblocked Halted (without needs-owner) in InReview
    const blockedBacklog = createInitialIssueRecord(2252, { isTask: true, authorTrusted: true, blockedBy: [2200] }, T0);
    const unblockedQueued = transition(
      blockedBacklog,
      2252,
      {
        type: 'blocker.closed',
        blockerNumber: 2200,
        liveOpenBlockedBy: [],
        fromNativeBlocking: true,
        hasNeedsOwnerLabel: false,
        isTask: true,
        authorTrusted: true,
        queuedPr,
        killSwitch: false,
      },
      T0 + 3000,
    );
    assert.equal(unblockedQueued.next.state, 'InReview');
    assert.equal(unblockedQueued.next.activePrNumber, 2297);
    assert.equal(unblockedQueued.next.activePrSha, sha);
    assert.equal(
      unblockedQueued.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );
    assert.equal(
      unblockedQueued.effects.some((e) => e.kind === 'set-project-status' && e.status === 'In review'),
      true,
    );

    // Halted WITH needs-owner stays Halted even when queuedPr is present; WITHOUT needs-owner parks InReview (no worker)
    const blockedHalted = {
      ...blockedBacklog,
      state: 'Halted',
      haltedReason: 'identical_failure',
      substantiveFailures: 4,
    };
    const haltedStillNeedsOwner = transition(
      blockedHalted,
      2252,
      {
        type: 'blocker.closed',
        blockerNumber: 2200,
        liveOpenBlockedBy: [],
        fromNativeBlocking: true,
        hasNeedsOwnerLabel: true,
        queuedPr,
        killSwitch: false,
      },
      T0 + 3500,
    );
    assert.equal(haltedStillNeedsOwner.next.state, 'Halted');
    assert.equal(haltedStillNeedsOwner.effects.length, 0);

    const haltedClearedQueued = transition(
      blockedHalted,
      2252,
      {
        type: 'blocker.closed',
        blockerNumber: 2200,
        liveOpenBlockedBy: [],
        fromNativeBlocking: true,
        hasNeedsOwnerLabel: false,
        queuedPr,
        killSwitch: false,
      },
      T0 + 3600,
    );
    assert.equal(haltedClearedQueued.next.state, 'InReview');
    assert.equal(haltedClearedQueued.next.haltedReason, null);
    assert.equal(haltedClearedQueued.next.activePrNumber, 2297);
    assert.equal(
      haltedClearedQueued.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    // 3. worker.failed(open-pr) with live queuedPr parks InReview with zero substantive count / zero decompose / zero retry
    const openPrQueued = transition(
      running,
      2252,
      {
        type: 'worker.failed',
        stage: 'open-pr',
        summary: 'GH006: queued for merging cannot be updated',
        attempt: running.attemptCount,
        queuedPr,
        killSwitch: false,
      },
      T0 + 4000,
    );
    assert.equal(openPrQueued.next.state, 'InReview');
    assert.equal(openPrQueued.next.activePrNumber, 2297);
    assert.equal(openPrQueued.next.substantiveFailures, 0);
    assert.equal(
      openPrQueued.effects.some((e) => e.kind === 'dispatch-worker' || e.kind === 'dispatch-pm'),
      false,
    );
  });

  it('worker.failed stage=infra halts cleanly at 8x consecutive identical (infra_loop) and resets on distinct sig / PR / reset', () => {
    // stage=infra retries 7x identical without counting substantive failures, resets on distinct sig or PR open, halts on 8th identical
    let rec = transition(
      null,
      2663,
      { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
      T0,
    ).next;
    for (let i = 1; i <= 4; i++) {
      const f = transition(
        rec,
        2663,
        { type: 'worker.failed', stage: 'infra', summary: 'deadbeef01234567', killSwitch: false },
        T0 + i * 10_000,
      );
      assert.equal(f.next.state, 'Ready');
      assert.equal(f.next.consecutiveInfraFailures, i);
      assert.equal(f.next.substantiveFailures, 0);
      rec = transition(f.next, 2663, { type: 'dispatch.launch', killSwitch: false }, T0 + i * 10_000 + 1000).next;
    }
    // Distinct infra signature resets consecutiveInfraFailures to 1
    const diffInfra = transition(
      rec,
      2663,
      { type: 'worker.failed', stage: 'infra', summary: '1111222233334444', killSwitch: false },
      T0 + 60_000,
    );
    assert.equal(diffInfra.next.state, 'Ready');
    assert.equal(diffInfra.next.consecutiveInfraFailures, 1);
    assert.equal(diffInfra.next.lastInfraSignature, '1111222233334444');
    rec = transition(diffInfra.next, 2663, { type: 'dispatch.launch', killSwitch: false }, T0 + 61_000).next;

    // 6 more identical hits (total 7) still stay Ready + schedule retry alarm
    for (let i = 2; i <= FSM_THRESHOLDS.maxIdenticalInfraFailures - 1; i++) {
      const f = transition(
        rec,
        2663,
        { type: 'worker.failed', stage: 'infra', summary: '1111222233334444', killSwitch: false },
        T0 + 60_000 + i * 10_000,
      );
      assert.equal(f.next.state, 'Ready');
      assert.equal(f.next.consecutiveInfraFailures, i);
      assert.equal(f.next.substantiveFailures, 0);
      assert.equal(
        f.effects.some((e) => e.kind === 'schedule-retry-alarm'),
        true,
      );
      rec = transition(
        f.next,
        2663,
        { type: 'dispatch.launch', killSwitch: false },
        T0 + 60_000 + i * 10_000 + 1000,
      ).next;
    }

    // 8th consecutive identical infra failure halts cleanly with infra_loop + needs-owner (no retry alarm)
    const infraHalt = transition(
      rec,
      2663,
      { type: 'worker.failed', stage: 'infra', summary: '1111222233334444', killSwitch: false },
      T0 + 200_000,
    );
    assert.equal(infraHalt.next.state, 'Halted');
    assert.equal(infraHalt.next.haltedReason, 'infra_loop');
    assert.equal(infraHalt.next.consecutiveInfraFailures, FSM_THRESHOLDS.maxIdenticalInfraFailures);
    assert.equal(infraHalt.next.substantiveFailures, 0);
    assert.equal(
      infraHalt.effects.some((e) => e.kind === 'add-label' && e.label === 'needs-owner'),
      true,
    );
    assert.equal(
      infraHalt.effects.some((e) => e.kind === 'post-comment' && e.body.includes('infra=8')),
      true,
    );
    assert.equal(
      infraHalt.effects.some((e) => e.kind === 'schedule-retry-alarm' || e.kind === 'dispatch-worker'),
      false,
    );

    // Operator reset clears infra streak and relaunches cleanly
    const reset = transition(
      infraHalt.next,
      2663,
      { type: 'operator.reset', senderTrusted: true, killSwitch: false },
      T0 + 210_000,
    );
    assert.equal(reset.next.state, 'Running');
    assert.equal(reset.next.haltedReason, null);
    assert.equal(reset.next.lastInfraSignature, null);
    assert.equal(reset.next.consecutiveInfraFailures, 0);

    // Opening a PR also clears infra streak
    const withStreak = { ...reset.next, lastInfraSignature: '1111222233334444', consecutiveInfraFailures: 5 };
    const opened = transition(
      withStreak,
      2663,
      { type: 'worker.pr_opened', prNumber: 2700, headSha: 'd'.repeat(40), attempt: withStreak.attemptCount },
      T0 + 220_000,
    );
    assert.equal(opened.next.state, 'InReview');
    assert.equal(opened.next.lastInfraSignature, null);
    assert.equal(opened.next.consecutiveInfraFailures, 0);

    // cron.lease_expired increments substantiveFailures and resets infra streak (infra x7 -> lease expiry -> infra x1 must NOT halt)
    const nearCapRunning = {
      ...reset.next,
      state: 'Running',
      lastInfraSignature: '1111222233334444',
      consecutiveInfraFailures: FSM_THRESHOLDS.maxIdenticalInfraFailures - 1,
      leaseExpiresAt: T0 + 230_000,
    };
    const expired = transition(
      nearCapRunning,
      2663,
      { type: 'cron.lease_expired', killSwitch: false },
      T0 + 230_000 + FSM_THRESHOLDS.staleRecoveryMs + 1,
    );
    assert.equal(expired.next.state, 'Running');
    assert.equal(expired.next.substantiveFailures, 1);
    assert.equal(expired.next.lastInfraSignature, null);
    assert.equal(expired.next.consecutiveInfraFailures, 0);
    const afterExpiryInfra = transition(
      expired.next,
      2663,
      { type: 'worker.failed', stage: 'infra', summary: '1111222233334444', killSwitch: false },
      T0 + 230_000 + FSM_THRESHOLDS.staleRecoveryMs + 5_000,
    );
    assert.equal(afterExpiryInfra.next.state, 'Ready');
    assert.equal(afterExpiryInfra.next.haltedReason, null);
    assert.equal(afterExpiryInfra.next.consecutiveInfraFailures, 1);
  });

  it('worker.failed stage=spec halts immediately with spec_invalid (zero retries, zero slow escalation)', () => {
    const running = {
      ...transition(
        null,
        2662,
        { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
        T0,
      ).next,
      lastInfraSignature: 'runner-lost',
      consecutiveInfraFailures: 3,
    };
    const halted = transition(
      running,
      2662,
      {
        type: 'worker.failed',
        stage: 'spec',
        summary: 'a1b2c3d4e5f60718',
        attempt: 1,
        runId: 50606073032,
        killSwitch: false,
      },
      T0 + 1000,
    );
    assert.equal(halted.next.state, 'Halted');
    assert.equal(halted.next.haltedReason, 'spec_invalid');
    assert.equal(halted.next.modelTier, 'primary');
    assert.equal(halted.next.substantiveFailures, 0);
    assert.equal(halted.next.lastInfraSignature, null);
    assert.equal(halted.next.consecutiveInfraFailures, 0);
    assert.equal(halted.next.activePrNumber, null);
    assert.equal(
      halted.effects.some((e) => e.kind === 'add-label' && e.label === 'needs-owner'),
      true,
    );
    assert.equal(
      halted.effects.some((e) => e.kind === 'set-project-status' && e.status === 'Backlog'),
      true,
    );
    assert.equal(
      halted.effects.some((e) => e.kind === 'dispatch-worker' || e.kind === 'schedule-retry-alarm'),
      false,
    );
  });
});
