import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FSM_THRESHOLDS } from '../../pm-work/project-bridge/src/config.ts';
import { createMemoryKv, createMemorySql, createMockDoStorage, installCloudflareShim } from './_helpers.mjs';

installCloudflareShim();
const { BridgeSqlStore, BridgeStateDO, OUTBOX_INFLIGHT_LEASE_MS } =
  await import('../../pm-work/project-bridge/src/issue-do.ts');

const T0 = 1_765_000_000_000;

describe('BridgeSqlStore & BridgeStateDO (SQLite)', () => {
  it('creates 4 tables, persists CRUD, and enforces idempotency keys with pruning', () => {
    const sql = createMemorySql();
    const store = new BridgeSqlStore(sql);

    const first = store.applyEvent(
      10,
      {
        type: 'issue.opened',
        isTask: true,
        authorTrusted: true,
        blockedBy: [],
        nodeId: 'I_10',
        killSwitch: false,
      },
      T0,
      'webhook:del-1',
    );
    assert.equal(first.duplicate, false);
    assert.equal(first.record.state, 'Running');
    assert.equal(first.record.attemptCount, 1);

    // Duplicate delivery is strictly idempotent
    const dup = store.applyEvent(
      10,
      { type: 'worker.failed', stage: 'agent', summary: 'boom', killSwitch: false },
      T0 + 1000,
      'webhook:del-1',
    );
    assert.equal(dup.duplicate, true);
    assert.equal(dup.effects.length, 0);
    assert.equal(store.getIssue(10)?.substantiveFailures, 0);

    // Idempotency key pruning
    assert.equal(store.hasIdempotencyKey('webhook:del-1'), true);
    store.pruneIdempotencyKeys(T0 + FSM_THRESHOLDS.idempotencyRetentionMs + 1);
    assert.equal(store.hasIdempotencyKey('webhook:del-1'), false);
  });

  it('atomically unblocks dependents in one SQL sweep on issue.closed', () => {
    const store = new BridgeSqlStore(createMemorySql());
    store.seedIssues(
      [
        { issueNumber: 1, state: 'Running', isTask: true, authorTrusted: true, blockedBy: [] },
        { issueNumber: 2, state: 'Backlog', isTask: true, authorTrusted: true, blockedBy: [1] },
        { issueNumber: 3, state: 'Backlog', isTask: true, authorTrusted: true, blockedBy: [1, 99] },
        {
          issueNumber: 4,
          state: 'Halted',
          isTask: true,
          authorTrusted: true,
          blockedBy: [1],
          haltedReason: 'needs_owner',
        },
      ],
      T0,
    );

    const closed = store.applyEvent(
      1,
      {
        type: 'issue.closed',
        stateReason: 'completed',
        killSwitch: false,
        liveDependents: [
          {
            issueNumber: 2,
            nodeId: null,
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: false,
            openBlockedBy: [],
            fromNativeBlocking: true,
          },
          {
            issueNumber: 3,
            nodeId: null,
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: false,
            openBlockedBy: [99],
            fromNativeBlocking: true,
          },
          {
            issueNumber: 4,
            nodeId: null,
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: true,
            openBlockedBy: [],
            fromNativeBlocking: true,
          },
        ],
      },
      T0 + 1000,
    );
    assert.equal(closed.record.state, 'Done');
    assert.deepEqual(closed.unblockedIssues, [2, 4]);
    assert.equal(store.getIssue(2)?.state, 'Running');
    assert.deepEqual(store.getIssue(2)?.blockedBy, []);
    assert.equal(store.getIssue(3)?.state, 'Backlog');
    assert.deepEqual(store.getIssue(3)?.blockedBy, [99]);
    // Halted issue still carrying needs-owner stays strictly Halted even after blocker closes
    assert.equal(store.getIssue(4)?.state, 'Halted');
    assert.equal(
      closed.effects.some((e) => e.kind === 'dispatch-worker' && e.issueNumber === 2),
      true,
    );
    assert.equal(
      closed.effects.some((e) => e.kind === 'dispatch-worker' && e.issueNumber === 4),
      false,
    );
    assert.equal(
      closed.effects.some((e) => e.kind === 'dispatch-pm' && e.mode === 'replenish'),
      true,
    );
  });

  it('recovers expired leases >180m, drains Ready queue with limits, and seeds idempotently', () => {
    const store = new BridgeSqlStore(createMemorySql());
    store.applyEvent(
      20,
      { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
      T0,
    );
    store.applyEvent(
      21,
      { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: true },
      T0,
    );
    store.applyEvent(
      22,
      { type: 'issue.opened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: true },
      T0,
    );

    // Drain Ready with limit=1
    const d1 = store.drainReadyIssues(T0 + 1000, 1);
    assert.deepEqual(d1.launched, [21]);
    assert.equal(d1.remaining, 1);
    assert.equal(store.getIssue(21)?.state, 'Running');
    assert.equal(store.getIssue(22)?.state, 'Ready');

    // Recover expired lease for #20 only (>180m after T0)
    const r = store.recoverExpiredLeases(T0 + FSM_THRESHOLDS.staleRecoveryMs + 1, 8);
    assert.deepEqual(r.recovered, [20]);
    assert.equal(store.getIssue(20)?.substantiveFailures, 1);

    // Seed idempotency: strictly insert-only (skips existing); authorTrusted defaults false (L-111)
    const s1 = store.seedIssues(
      [
        { issueNumber: 20, state: 'Backlog' },
        { issueNumber: 30, state: 'Ready' },
      ],
      T0 + 5000,
    );
    assert.deepEqual(s1, { inserted: 1, skipped: 1 });
    assert.equal(store.getIssue(20)?.state, 'Running');
    assert.equal(store.getIssue(30)?.authorTrusted, false);
    assert.throws(() => store.seedIssues([{ issueNumber: -5, state: 'Ready' }], T0), /Invalid issueNumber/);
    assert.throws(() => store.seedIssues([{ issueNumber: 31, state: 'Bogus' }], T0), /Invalid state/);
    assert.throws(() => store.seedIssues([{ issueNumber: 32, state: 'InReview' }], T0), /activePrNumber/);
    store.seedIssues([{ issueNumber: 33, state: 'Running', isTask: true, authorTrusted: true }], T0 + 5500);
    assert.equal(store.getIssue(33)?.leaseExpiresAt, T0 + 5500 + FSM_THRESHOLDS.leaseMs);
    const s2 = store.seedIssues([{ issueNumber: 20, state: 'Backlog' }], T0 + 6000);
    assert.deepEqual(s2, { inserted: 0, skipped: 1 });
    assert.equal(store.getIssue(20)?.state, 'Running');
  });

  it('persists dependabot_prs, enforces cooldowns, and serves BridgeStateDO HTTP endpoints', async () => {
    const storage = createMockDoStorage();
    const doInst = new BridgeStateDO({ storage }, {});

    const seedRes = await doInst.fetch(
      new Request('https://do/seed', {
        method: 'POST',
        body: JSON.stringify({
          issues: [{ issueNumber: 55, state: 'Running', isTask: true, authorTrusted: true }],
          now: T0,
        }),
      }),
    );
    assert.equal((await seedRes.json()).inserted, 1);

    const failRes = await doInst.fetch(
      new Request('https://do/event', {
        method: 'POST',
        body: JSON.stringify({
          issueNumber: 55,
          event: { type: 'worker.failed', stage: 'infra', summary: 'network', killSwitch: false },
          now: T0 + 1000,
        }),
      }),
    );
    const failJson = await failRes.json();
    assert.equal(failJson.record.state, 'Ready');
    assert.equal(failJson.outboxId, null);
    assert.equal(storage.alarms.length, 1);

    const cd1 = await (
      await doInst.fetch(
        new Request('https://do/cooldown', {
          method: 'POST',
          body: JSON.stringify({ key: 'k1', cooldownMs: 60_000, now: T0 }),
        }),
      )
    ).json();
    const cd2 = await (
      await doInst.fetch(
        new Request('https://do/cooldown', {
          method: 'POST',
          body: JSON.stringify({ key: 'k1', cooldownMs: 60_000, now: T0 + 10_000 }),
        }),
      )
    ).json();
    const cd3 = await (
      await doInst.fetch(
        new Request('https://do/cooldown', {
          method: 'POST',
          body: JSON.stringify({ key: 'k1', cooldownMs: 60_000, now: T0 + 60_001 }),
        }),
      )
    ).json();
    assert.deepEqual([cd1.allowed, cd2.allowed, cd3.allowed], [true, false, true]);

    const stats = await (await doInst.fetch(new Request('https://do/stats'))).json();
    assert.equal(stats.total, 1);
    assert.equal(stats.byState.Ready, 1);

    // /cron/* routes MUST fail closed when KILL_SWITCH_KV is unbound (even if body supplies killSwitch: false)
    await doInst.fetch(
      new Request('https://do/seed', {
        method: 'POST',
        body: JSON.stringify({
          issues: [{ issueNumber: 56, state: 'Running', isTask: true, authorTrusted: true }],
          now: T0,
        }),
      }),
    );
    const drainClosed = await (
      await doInst.fetch(
        new Request('https://do/cron/drain-ready', {
          method: 'POST',
          body: JSON.stringify({ now: T0 + 60_000, limit: 10, killSwitch: false }),
        }),
      )
    ).json();
    assert.deepEqual(drainClosed, { launched: [], rechecked: [], remaining: 0, effects: [], outboxId: null });
    assert.equal((await (await doInst.fetch(new Request('https://do/issue/55'))).json()).issue.state, 'Ready');

    const recoverClosed = await (
      await doInst.fetch(
        new Request('https://do/cron/recover-stale', {
          method: 'POST',
          body: JSON.stringify({ now: T0 + FSM_THRESHOLDS.staleRecoveryMs + 60_000, limit: 10, killSwitch: false }),
        }),
      )
    ).json();
    assert.deepEqual(recoverClosed, { recovered: [], effects: [], outboxId: null });
    assert.equal((await (await doInst.fetch(new Request('https://do/issue/56'))).json()).issue.substantiveFailures, 0);
  });

  it('rolls back entire SQLite transaction atomically on mid-unblock error (zero partial state or claimed key)', () => {
    const baseSql = createMemorySql();
    let failOnDependent = false;
    let upsertCalls = 0;
    const faultingSql = {
      exec(query, ...bindings) {
        if (failOnDependent && query.includes('INSERT INTO issues')) {
          upsertCalls++;
          if (upsertCalls === 2) throw new Error('simulated sqlite disk I/O error');
        }
        return baseSql.exec(query, ...bindings);
      },
    };
    const store = new BridgeSqlStore(faultingSql);
    store.seedIssues(
      [
        { issueNumber: 1, state: 'Running', isTask: true, authorTrusted: true, blockedBy: [] },
        { issueNumber: 2, state: 'Backlog', isTask: true, authorTrusted: true, blockedBy: [1] },
      ],
      T0,
    );

    failOnDependent = true;
    assert.throws(() => {
      store.applyEvent(
        1,
        {
          type: 'issue.closed',
          stateReason: 'completed',
          killSwitch: false,
          liveDependents: [
            {
              issueNumber: 2,
              nodeId: null,
              isOpen: true,
              isTask: true,
              authorTrusted: true,
              hasNeedsOwnerLabel: false,
              openBlockedBy: [],
              fromNativeBlocking: true,
            },
          ],
        },
        T0 + 500,
        'webhook:atomic-close-1',
      );
    }, /simulated sqlite disk I\/O error/);

    // Verify full rollback: #1 still Running, #2 still blocked by [1], idempotency key NOT claimed, outbox empty
    failOnDependent = false;
    assert.equal(store.getIssue(1)?.state, 'Running');
    assert.equal(store.getIssue(2)?.state, 'Backlog');
    assert.deepEqual(store.getIssue(2)?.blockedBy, [1]);
    assert.equal(store.hasIdempotencyKey('webhook:atomic-close-1'), false);
    assert.equal(store.listOutbox().length, 0);
  });

  it('persists durable outbox atomically, schedules alarm backoff on failure, and flushes via DO alarm()', async () => {
    const storage = createMockDoStorage();
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const doInst = new BridgeStateDO({ storage }, { KILL_SWITCH_KV: ksKv });

    const openedRes = await (
      await doInst.fetch(
        new Request('https://do/event', {
          method: 'POST',
          body: JSON.stringify({
            issueNumber: 77,
            event: {
              type: 'issue.opened',
              isTask: true,
              authorTrusted: true,
              blockedBy: [],
              nodeId: 'I_77',
              killSwitch: false,
            },
            idempotencyKey: 'webhook:open-77',
            now: T0,
          }),
        }),
      )
    ).json();
    assert.ok(openedRes.outboxId, 'expected outboxId persisted atomically');
    // Safety alarm wakes right when the 60s inline in-flight lease expires if executeWithOutbox crashes
    assert.equal(storage.alarms.at(-1), T0 + OUTBOX_INFLIGHT_LEASE_MS);

    // While in-flight leased (T0 + 10s < T0 + 60s), claim/due skip the entry so alarm() cannot race inline!
    const leasedEarly = await (
      await doInst.fetch(
        new Request('https://do/outbox/claim', {
          method: 'POST',
          body: JSON.stringify({ now: T0 + 10_000 }),
        }),
      )
    ).json();
    assert.equal(leasedEarly.entries.length, 0);

    // When kill switch is ON during alarm(), pending outbox entries re-arm the alarm instead of stranding
    ksKv.store.set('agent_kill_switch', 'on');
    const alarmsBeforeKs = storage.alarms.length;
    await doInst.alarm();
    assert.equal(storage.alarms.length, alarmsBeforeKs + 1);
    ksKv.store.set('agent_kill_switch', 'off');

    // Per-effect checkpoint: advancing progress saves completedCount and refreshes leaseUntil
    const progRes = await (
      await doInst.fetch(
        new Request('https://do/outbox/progress', {
          method: 'POST',
          body: JSON.stringify({ outboxId: openedRes.outboxId, completedCount: 1, now: T0 + 20_000 }),
        }),
      )
    ).json();
    assert.equal(progRes.ok, true);
    assert.equal(progRes.completed, false);

    // Still leased at T0 + 65s because progress refreshed leaseUntil to T0 + 80s
    const stillLeased = await (
      await doInst.fetch(
        new Request('https://do/outbox/due', {
          method: 'POST',
          body: JSON.stringify({ now: T0 + 65_000 }),
        }),
      )
    ).json();
    assert.equal(stillLeased.entries.length, 0);

    // Simulate transient GitHub failure on effect #1 -> clears leaseUntil, saves completedCount=1 & schedules alarm
    const fail1 = await (
      await doInst.fetch(
        new Request('https://do/outbox/fail', {
          method: 'POST',
          body: JSON.stringify({ outboxId: openedRes.outboxId, now: T0, completedCount: 1 }),
        }),
      )
    ).json();
    assert.equal(fail1.deadLettered, false);
    assert.equal(fail1.nextAttemptAt, T0 + FSM_THRESHOLDS.outboxBaseRetryMs);
    assert.equal(storage.alarms.at(-1), T0 + FSM_THRESHOLDS.outboxBaseRetryMs);

    // Before backoff expires -> not due; after backoff expires -> claim returns entry and sets new lease!
    const dueEarly = await (
      await doInst.fetch(
        new Request('https://do/outbox/due', {
          method: 'POST',
          body: JSON.stringify({ now: T0 + 1000 }),
        }),
      )
    ).json();
    assert.equal(dueEarly.entries.length, 0);

    const claimed = await (
      await doInst.fetch(
        new Request('https://do/outbox/claim', {
          method: 'POST',
          body: JSON.stringify({ now: T0 + FSM_THRESHOLDS.outboxBaseRetryMs + 1 }),
        }),
      )
    ).json();
    assert.equal(claimed.entries.length, 1);
    assert.equal(claimed.entries[0].id, openedRes.outboxId);
    assert.equal(claimed.entries[0].completedCount, 1);

    // Second concurrent claim at the same timestamp sees 0 entries because first claim leased it
    const claimedTwice = await (
      await doInst.fetch(
        new Request('https://do/outbox/claim', {
          method: 'POST',
          body: JSON.stringify({ now: T0 + FSM_THRESHOLDS.outboxBaseRetryMs + 2 }),
        }),
      )
    ).json();
    assert.equal(claimedTwice.entries.length, 0);

    // Advancing progress to effects.length auto-deletes the outbox entry cleanly
    const progDone = await (
      await doInst.fetch(
        new Request('https://do/outbox/progress', {
          method: 'POST',
          body: JSON.stringify({
            outboxId: openedRes.outboxId,
            completedCount: claimed.entries[0].effects.length,
          }),
        }),
      )
    ).json();
    assert.equal(progDone.completed, true);
    const afterAck = await (
      await doInst.fetch(
        new Request('https://do/outbox/due', {
          method: 'POST',
          body: JSON.stringify({ now: T0 + 999_999 }),
        }),
      )
    ).json();
    assert.equal(afterAck.entries.length, 0);
  });

  it('persists defer-review-recheck during killSwitch and drains it into auto-merge-recheck on resume', () => {
    const store = new BridgeSqlStore(createMemorySql());
    const sha = 'b'.repeat(40);
    store.seedIssues(
      [
        {
          issueNumber: 88,
          state: 'InReview',
          isTask: true,
          authorTrusted: true,
          activePrNumber: 588,
          activePrSha: sha,
        },
      ],
      T0,
    );
    const res = store.applyEvent(
      88,
      { type: 'review.approved', headSha: sha, allRequiredGreen: true, killSwitch: true },
      T0 + 1000,
    );
    assert.equal(res.outboxId, null);
    assert.equal(res.record.state, 'InReview');

    const drained = store.drainReadyIssues(T0 + 2000, 10, 0);
    assert.deepEqual(drained.launched, []);
    assert.deepEqual(drained.rechecked, [88]);
    assert.equal(
      drained.effects.some((e) => e.kind === 'dispatch-review' && e.prNumber === 588 && e.headSha === sha),
      true,
    );
    assert.ok(drained.outboxId);

    // Cooldown-deferred recheck honors notBefore and drains via steady-state sweep once cooldown elapses
    store.applyEvent(
      88,
      { type: 'review.approved', headSha: sha, allRequiredGreen: true, suppressDispatch: true, killSwitch: false },
      T0 + 3000,
    );
    const tooEarly = store.drainReadyIssues(T0 + 3000 + 10_000, 10, 5 * 60_000);
    assert.deepEqual(tooEarly.rechecked, []);
    const afterCooldown = store.drainReadyIssues(
      T0 + 3000 + FSM_THRESHOLDS.autoMergeRecheckCooldownMs + 1,
      10,
      5 * 60_000,
    );
    assert.deepEqual(afterCooldown.rechecked, [88]);

    // Retry-alarm failure backs off exponentially and dead-letters at outboxMaxAttempts (no 1 Hz infinite loop)
    store.setMeta('alarm:retry:99', String(T0));
    let lastFail = null;
    for (let i = 1; i <= FSM_THRESHOLDS.outboxMaxAttempts; i++) {
      lastFail = store.recordRetryAlarmFailure(99, T0 + i * 1000);
      if (i < FSM_THRESHOLDS.outboxMaxAttempts) {
        assert.equal(lastFail.deadLettered, false);
        assert.ok((lastFail.nextAttemptAt ?? 0) > T0 + i * 1000);
      }
    }
    assert.equal(lastFail?.deadLettered, true);
    assert.equal(store.getMeta('alarm:retry:99'), null);

    // Closed client-error retry persists in DO and respects backoff/dead-letter cap
    const nextCe = store.enqueueClosedClientErrorRetry(
      { fingerprint: 'f'.repeat(24), issueNumber: 901, stateReason: 'not_planned', closedAt: null },
      T0,
    );
    assert.equal(nextCe, T0 + FSM_THRESHOLDS.outboxBaseRetryMs);
    assert.equal(store.listDueClosedClientErrorRetries(T0 + 1000).length, 0);
    assert.equal(store.listDueClosedClientErrorRetries(nextCe).length, 1);
    store.ackClosedClientErrorRetry(901);
    assert.equal(store.listDueClosedClientErrorRetries(nextCe + 1000).length, 0);

    // Malformed ce_close_retry row is purged by getNextAlarmTime() instead of pinning alarm at 1 Hz
    if (drained.outboxId) store.ackOutbox(drained.outboxId);
    if (afterCooldown.outboxId) store.ackOutbox(afterCooldown.outboxId);
    store.setMeta('ce_close_retry:bad', JSON.stringify({ nextAttemptAt: T0 - 1000 }));
    assert.equal(store.getNextAlarmTime(), null);
    assert.equal(store.getMeta('ce_close_retry:bad'), null);
    assert.throws(
      () =>
        store.enqueueClosedClientErrorRetry({ fingerprint: '', issueNumber: 0, stateReason: null, closedAt: null }, T0),
      /Invalid closed client-error retry payload/,
    );
  });

  it('Bug 1 (#1453): issue.closed reconciles live GitHub blocking dependents atomically (auto-resets former-Halted without needs-owner, keeps needs-owner Halted)', () => {
    const store = new BridgeSqlStore(createMemorySql());
    store.seedIssues(
      [
        { issueNumber: 2520, state: 'Running', isTask: true, authorTrusted: true, blockedBy: [] },
        // #2338: Halted with stale blockedBy=[] in DO (native blocked_by -> #2520 added after halt) and needs-owner cleared
        {
          issueNumber: 2338,
          state: 'Halted',
          isTask: true,
          authorTrusted: true,
          blockedBy: [],
          haltedReason: 'identical_failure',
        },
        // #2377: Halted WITH needs-owner label still attached (even with blockedBy=[2520] in SQL!) -> MUST stay Halted
        {
          issueNumber: 2377,
          state: 'Halted',
          isTask: true,
          authorTrusted: true,
          blockedBy: [2520],
          haltedReason: 'identical_failure',
        },
        // #2302: Halted WITHOUT needs-owner, still blocked by #2519 -> stays Halted with synced blockedBy=[2519]
        {
          issueNumber: 2302,
          state: 'Halted',
          isTask: true,
          authorTrusted: true,
          blockedBy: [],
          haltedReason: 'substantive_cap',
        },
      ],
      T0,
    );
    // Simulate #2338 having exhausted 10 attempts and single-shot slow_used prior to halt
    const prior2338 = store.getIssue(2338);
    store.upsertIssue({
      ...prior2338,
      attemptCount: 10,
      substantiveFailures: 8,
      consecutiveIdenticalFailures: 4,
      modelTier: 'slow_used',
    });

    const closed = store.applyEvent(
      2520,
      {
        type: 'issue.closed',
        stateReason: 'completed',
        killSwitch: false,
        liveDependents: [
          {
            issueNumber: 2338,
            nodeId: 'I_2338',
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: false,
            openBlockedBy: [],
            fromNativeBlocking: true,
          },
          {
            issueNumber: 2377,
            nodeId: 'I_2377',
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: true,
            openBlockedBy: [],
            fromNativeBlocking: true,
          },
          {
            issueNumber: 2302,
            nodeId: 'I_2302',
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: false,
            openBlockedBy: [2519],
            fromNativeBlocking: true,
          },
          {
            issueNumber: 2389,
            nodeId: 'I_2389',
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: false,
            openBlockedBy: [],
            fromNativeBlocking: true,
          },
        ],
      },
      T0 + 1000,
    );

    assert.equal(closed.record.state, 'Done');
    assert.deepEqual(
      closed.unblockedIssues.sort((a, b) => a - b),
      [2338, 2377, 2389],
    );

    // #2338 auto-reset & dispatched with monotonic attemptCount=11 and slow_used preserved
    const after2338 = store.getIssue(2338);
    assert.equal(after2338?.state, 'Running');
    assert.equal(after2338?.attemptCount, 11);
    assert.equal(after2338?.substantiveFailures, 0);
    assert.equal(after2338?.consecutiveIdenticalFailures, 0);
    assert.equal(after2338?.haltedReason, null);
    assert.equal(after2338?.modelTier, 'slow_used');
    assert.deepEqual(after2338?.blockedBy, []);
    assert.equal(
      closed.effects.some(
        (e) =>
          e.kind === 'dispatch-worker' &&
          e.issueNumber === 2338 &&
          e.attempt === 11 &&
          e.modelTier === 'primary' &&
          e.reason === 'unblocked-retry',
      ),
      true,
    );

    // #2377 kept strictly Halted because needs-owner label is still present
    const after2377 = store.getIssue(2377);
    assert.equal(after2377?.state, 'Halted');
    assert.equal(after2377?.haltedReason, 'identical_failure');
    assert.equal(
      closed.effects.some((e) => e.kind === 'dispatch-worker' && e.issueNumber === 2377),
      false,
    );

    // #2302 stays Halted and syncs remaining open blocker [2519]
    const after2302 = store.getIssue(2302);
    assert.equal(after2302?.state, 'Halted');
    assert.deepEqual(after2302?.blockedBy, [2519]);
    assert.equal(
      closed.effects.some((e) => e.kind === 'dispatch-worker' && e.issueNumber === 2302),
      false,
    );

    // #2389 (unseeded native dependent) initialized & launched cleanly
    const after2389 = store.getIssue(2389);
    assert.equal(after2389?.state, 'Running');
    assert.equal(
      closed.effects.some((e) => e.kind === 'dispatch-worker' && e.issueNumber === 2389 && e.reason === 'unblocked'),
      true,
    );

    // Fail-closed SQL-only paths:
    // (a) GraphQL outage (liveDependents omitted) or (c) body-text-only blocker (liveDependents: [])
    //     MUST NEVER auto-relaunch Halted (identical_failure) tasks!
    // (b) failClosed: true live sentinel on a SQL-tracked Backlog task MUST NOT unblock or launch it!
    const storeFc = new BridgeSqlStore(createMemorySql());
    storeFc.seedIssues(
      [
        { issueNumber: 3001, state: 'Running', isTask: true, authorTrusted: true },
        { issueNumber: 3002, state: 'Running', isTask: true, authorTrusted: true },
        {
          issueNumber: 3010,
          state: 'Halted',
          isTask: true,
          authorTrusted: true,
          blockedBy: [3001],
          haltedReason: 'identical_failure',
        },
        {
          issueNumber: 3011,
          state: 'Halted',
          isTask: true,
          authorTrusted: true,
          blockedBy: [3002],
          haltedReason: 'identical_failure',
        },
        {
          issueNumber: 3012,
          state: 'Backlog',
          isTask: true,
          authorTrusted: true,
          blockedBy: [3002],
        },
        {
          issueNumber: 3013,
          state: 'Backlog',
          isTask: true,
          authorTrusted: true,
          blockedBy: [3001],
        },
        {
          issueNumber: 3014,
          state: 'Backlog',
          isTask: true,
          authorTrusted: true,
          blockedBy: [3002],
        },
      ],
      T0,
    );
    // (a) GraphQL outage (no liveDependents + unblockRetryNeeded): BOTH Halted #3010 and Backlog #3013 stay held
    //     with blockedBy=[3001] preserved intact and durable unblock_retry:3001 scheduled for DO alarm recovery!
    const close3001 = storeFc.applyEvent(
      3001,
      { type: 'issue.closed', stateReason: 'completed', unblockRetryNeeded: true, killSwitch: false },
      T0 + 2000,
    );
    assert.equal(storeFc.getIssue(3010)?.state, 'Halted');
    assert.deepEqual(storeFc.getIssue(3010)?.blockedBy, [3001]);
    assert.equal(storeFc.getIssue(3013)?.state, 'Backlog');
    assert.deepEqual(storeFc.getIssue(3013)?.blockedBy, [3001]);
    assert.equal(close3001.unblockRetryAt, T0 + 2000 + FSM_THRESHOLDS.outboxBaseRetryMs);
    assert.deepEqual(storeFc.listDependents(3001), [3010, 3013]);
    assert.equal(
      close3001.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );
    // Durable retry recovery once GitHub recovers: #3010 (Halted without needs-owner) & #3013 (Backlog) both unblock & launch
    const due3001 = storeFc.listDueUnblockRetries(T0 + 2000 + FSM_THRESHOLDS.outboxBaseRetryMs);
    assert.equal(due3001.length, 1);
    assert.equal(due3001[0].closedIssue, 3001);
    const recovered3001 = storeFc.retryUnblockDependents(
      3001,
      [
        {
          issueNumber: 3010,
          nodeId: 'I_3010',
          isOpen: true,
          isTask: true,
          authorTrusted: true,
          hasNeedsOwnerLabel: false,
          openBlockedBy: [],
          closedBlockedBy: [3001],
          fromNativeBlocking: false,
        },
        {
          issueNumber: 3013,
          nodeId: 'I_3013',
          isOpen: true,
          isTask: true,
          authorTrusted: true,
          hasNeedsOwnerLabel: false,
          openBlockedBy: [],
          closedBlockedBy: [3001],
          fromNativeBlocking: false,
        },
      ],
      false,
      T0 + 2500,
      0,
    );
    assert.equal(recovered3001.skipped, false);
    assert.equal(storeFc.getIssue(3010)?.state, 'Running');
    assert.equal(storeFc.getIssue(3013)?.state, 'Running');
    assert.ok(recovered3001.outboxId);
    storeFc.ackUnblockRetry(3001, due3001[0].nextAttemptAt);
    assert.equal(storeFc.listDueUnblockRetries(T0 + 999_999).length, 0);

    // (b) failClosed sentinel on #3012 + (c) body-only blockers on Halted #3011 & Backlog #3014 (absent from liveDependents)
    const close3002 = storeFc.applyEvent(
      3002,
      {
        type: 'issue.closed',
        stateReason: 'completed',
        killSwitch: false,
        liveDependents: [
          {
            issueNumber: 3012,
            nodeId: 'I_3012',
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: true,
            openBlockedBy: [3002],
            fromNativeBlocking: true,
            failClosed: true,
          },
        ],
      },
      T0 + 3000,
    );
    assert.equal(storeFc.getIssue(3011)?.state, 'Halted');
    assert.deepEqual(storeFc.getIssue(3011)?.blockedBy, [3002]);
    assert.equal(storeFc.getIssue(3012)?.state, 'Backlog');
    assert.deepEqual(storeFc.getIssue(3012)?.blockedBy, [3002]);
    assert.equal(storeFc.getIssue(3014)?.state, 'Backlog');
    assert.deepEqual(storeFc.getIssue(3014)?.blockedBy, [3002]);
    assert.equal(close3002.unblockRetryAt, T0 + 3000 + FSM_THRESHOLDS.outboxBaseRetryMs);
    assert.equal(
      close3002.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
    );

    // Unblock retry backoff NEVER dead-letters/halts on a retry-count cap (L-117/L-119/L-126):
    // caps exponential backoff at 15m, requests a single diagnostic comment at outboxMaxAttempts,
    // keeps blockedBy intact until recovery, and purges malformed rows in getNextAlarmTime().
    let cursorTs = T0 + 3000 + FSM_THRESHOLDS.outboxBaseRetryMs;
    let notifyCount = 0;
    for (let i = 1; i <= FSM_THRESHOLDS.outboxMaxAttempts + 3; i++) {
      const dueRow = storeFc.listDueUnblockRetries(cursorTs).find((r) => r.closedIssue === 3002);
      assert.ok(dueRow, `retry row must remain durable on attempt ${i}`);
      const res = storeFc.failUnblockRetry(3002, cursorTs, dueRow.nextAttemptAt);
      assert.ok((res.nextAttemptAt ?? 0) > cursorTs);
      assert.ok((res.nextAttemptAt ?? 0) <= cursorTs + 15 * 60_000);
      if (res.notifyDiagnostic) {
        notifyCount++;
        storeFc.markUnblockRetryNotified(3002, res.nextAttemptAt);
      }
      cursorTs = (res.nextAttemptAt ?? cursorTs) + 1;
    }
    assert.equal(notifyCount, 1, 'diagnostic notification triggers once at outboxMaxAttempts');
    assert.deepEqual(storeFc.getIssue(3011)?.blockedBy, [3002]);
    assert.deepEqual(storeFc.getIssue(3012)?.blockedBy, [3002]);
    assert.deepEqual(storeFc.getIssue(3014)?.blockedBy, [3002]);
    storeFc.ackUnblockRetry(3002);
    assert.equal(
      storeFc.listDueUnblockRetries(cursorTs + 999_999).find((r) => r.closedIssue === 3002),
      undefined,
    );
    storeFc.setMeta('unblock_retry:bad', JSON.stringify({ closedIssue: 0 }));
    storeFc.getNextAlarmTime();
    assert.equal(storeFc.getMeta('unblock_retry:bad'), null);

    // Missing liveDependents array on issue.closed also auto-schedules unblock_retry fail-closed
    storeFc.seedIssues([{ issueNumber: 3009, state: 'Running', isTask: true, authorTrusted: true }], T0 + 3100);
    const closeNoLive = storeFc.applyEvent(
      3009,
      { type: 'issue.closed', stateReason: 'completed', killSwitch: false },
      T0 + 3150,
    );
    assert.equal(closeNoLive.unblockRetryAt, T0 + 3150 + FSM_THRESHOLDS.outboxBaseRetryMs);
    storeFc.ackUnblockRetry(3009);

    // Reopened blocker skips retryUnblockDependents safely
    storeFc.applyEvent(
      3002,
      { type: 'issue.reopened', isTask: true, authorTrusted: true, blockedBy: [], killSwitch: false },
      T0 + 3200,
    );
    const skippedReopened = storeFc.retryUnblockDependents(3002, [], false, T0 + 3300, 0);
    assert.equal(skippedReopened.skipped, true);

    // Mixed body-text + native blockers in DO:
    // - #3020 has SQL body-text blocker [100] (still open) + native blocker #3003 -> closing #3003 preserves [100]
    // - #3021 is unseeded, hydrated from live blocking with body-parsed blocker [100] -> hydrates Backlog [100], no launch
    // - #3022 has body-parsed blocker [3001] (already Done in DO!) -> filtered out and launches cleanly
    storeFc.seedIssues(
      [
        { issueNumber: 3003, state: 'Running', isTask: true, authorTrusted: true },
        { issueNumber: 3020, state: 'Backlog', isTask: true, authorTrusted: true, blockedBy: [100] },
      ],
      T0 + 3500,
    );
    const close3003 = storeFc.applyEvent(
      3003,
      {
        type: 'issue.closed',
        stateReason: 'completed',
        killSwitch: false,
        liveDependents: [
          {
            issueNumber: 3020,
            nodeId: 'I_3020',
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: false,
            openBlockedBy: [],
            closedBlockedBy: [3003],
            fromNativeBlocking: true,
          },
          {
            issueNumber: 3021,
            nodeId: 'I_3021',
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: false,
            openBlockedBy: [100],
            closedBlockedBy: [3003],
            fromNativeBlocking: true,
          },
          {
            issueNumber: 3022,
            nodeId: 'I_3022',
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: false,
            openBlockedBy: [3001], // #3001 is already Done in DO
            closedBlockedBy: [3003],
            fromNativeBlocking: true,
          },
        ],
      },
      T0 + 4000,
    );
    assert.equal(storeFc.getIssue(3020)?.state, 'Backlog');
    assert.deepEqual(storeFc.getIssue(3020)?.blockedBy, [100]);
    assert.equal(storeFc.getIssue(3021)?.state, 'Backlog');
    assert.deepEqual(storeFc.getIssue(3021)?.blockedBy, [100]);
    assert.equal(storeFc.getIssue(3022)?.state, 'Running');
    assert.deepEqual(storeFc.getIssue(3022)?.blockedBy, []);
    assert.equal(
      close3003.effects.some((e) => e.kind === 'dispatch-worker' && e.issueNumber === 3020),
      false,
    );
    assert.equal(
      close3003.effects.some((e) => e.kind === 'dispatch-worker' && e.issueNumber === 3021),
      false,
    );
    assert.equal(
      close3003.effects.some((e) => e.kind === 'dispatch-worker' && e.issueNumber === 3022),
      true,
    );
  });

  it('migrates legacy 20-column SQLite issues table idempotently and persists infra counters + new halted reasons', () => {
    const sql = createMemorySql();
    sql.exec(`CREATE TABLE issues (
      issue_number INTEGER PRIMARY KEY,
      node_id TEXT,
      state TEXT NOT NULL,
      is_task INTEGER NOT NULL DEFAULT 1,
      author_trusted INTEGER NOT NULL DEFAULT 0,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      substantive_failures INTEGER NOT NULL DEFAULT 0,
      last_failure_signature TEXT,
      consecutive_identical_failures INTEGER NOT NULL DEFAULT 0,
      changes_requested_shas TEXT NOT NULL DEFAULT '[]',
      decompose_request_count INTEGER NOT NULL DEFAULT 0,
      pm_decomposed_count INTEGER NOT NULL DEFAULT 0,
      model_tier TEXT NOT NULL DEFAULT 'primary',
      active_pr_number INTEGER,
      active_pr_sha TEXT,
      active_run_id INTEGER,
      lease_expires_at INTEGER,
      blocked_by TEXT NOT NULL DEFAULT '[]',
      halted_reason TEXT,
      updated_at INTEGER NOT NULL
    )`);
    sql.exec(
      `INSERT INTO issues (
        issue_number, node_id, state, is_task, author_trusted, attempt_count, updated_at
      ) VALUES (2662, 'I_2662', 'Running', 1, 1, 3, ?)`,
      T0,
    );

    // First and second BridgeSqlStore instantiations migrate idempotently without losing legacy rows
    const store1 = new BridgeSqlStore(sql);
    const store2 = new BridgeSqlStore(sql);
    const migrated = store2.getIssue(2662);
    assert.ok(migrated);
    assert.equal(migrated.state, 'Running');
    assert.equal(migrated.attemptCount, 3);
    assert.equal(migrated.lastInfraSignature, null);
    assert.equal(migrated.consecutiveInfraFailures, 0);

    // Infra counters persist across reloads
    const fail1 = store1.applyEvent(
      2662,
      { type: 'worker.failed', stage: 'infra', summary: 'deadbeef01234567', attempt: 3, killSwitch: false },
      T0 + 1000,
    );
    assert.equal(fail1.record.state, 'Ready');
    const reloaded = store2.getIssue(2662);
    assert.equal(reloaded?.lastInfraSignature, 'deadbeef01234567');
    assert.equal(reloaded?.consecutiveInfraFailures, 1);

    // New HaltedReason values ('spec_invalid', 'infra_loop') are accepted by seedIssues
    const seeded = store2.seedIssues(
      [
        { issueNumber: 2664, state: 'Halted', isTask: true, authorTrusted: true, haltedReason: 'spec_invalid' },
        { issueNumber: 2665, state: 'Halted', isTask: true, authorTrusted: true, haltedReason: 'infra_loop' },
      ],
      T0 + 2000,
    );
    assert.deepEqual(seeded, { inserted: 2, skipped: 0 });
    assert.equal(store2.getIssue(2664)?.haltedReason, 'spec_invalid');
    assert.equal(store2.getIssue(2665)?.haltedReason, 'infra_loop');
  });
});
