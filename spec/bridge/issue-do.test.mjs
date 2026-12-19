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
      { type: 'issue.closed', stateReason: 'completed', killSwitch: false },
      T0 + 1000,
    );
    assert.equal(closed.record.state, 'Done');
    assert.deepEqual(closed.unblockedIssues, [2, 4]);
    assert.equal(store.getIssue(2)?.state, 'Running');
    assert.deepEqual(store.getIssue(2)?.blockedBy, []);
    assert.equal(store.getIssue(3)?.state, 'Backlog');
    assert.deepEqual(store.getIssue(3)?.blockedBy, [99]);
    // needs_owner halted issue stays Halted even after blocker closes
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
        { type: 'issue.closed', stateReason: 'completed', killSwitch: false },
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

  it('migrates legacy issues table missing consecutive_infra_failures and persists infra_cap halt', () => {
    const sql = createMemorySql();
    // Simulate pre-migration live BridgeStateDO issues schema (without consecutive_infra_failures column)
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
      `INSERT INTO issues (issue_number, state, is_task, author_trusted, attempt_count, updated_at)
       VALUES (501, 'Running', 1, 1, 1, ?)`,
      T0,
    );

    const store = new BridgeSqlStore(sql);
    const loaded = store.getIssue(501);
    assert.equal(loaded?.consecutiveInfraFailures, 0);

    // Hit maxConsecutiveInfraFailures and verify persistence across reads + seed validation for infra_cap
    for (let i = 1; i <= FSM_THRESHOLDS.maxConsecutiveInfraFailures; i++) {
      const fail = store.applyEvent(
        501,
        { type: 'worker.failed', stage: 'infra', summary: 'runner-lost', attempt: i, killSwitch: false },
        T0 + i * 1000,
      );
      if (i < FSM_THRESHOLDS.maxConsecutiveInfraFailures) {
        assert.equal(fail.record.state, 'Ready');
        assert.equal(fail.record.consecutiveInfraFailures, i);
        store.applyEvent(501, { type: 'dispatch.launch', killSwitch: false }, T0 + i * 1000 + 500);
      } else {
        assert.equal(fail.record.state, 'Halted');
        assert.equal(fail.record.haltedReason, 'infra_cap');
      }
    }
    const persisted = store.getIssue(501);
    assert.equal(persisted?.state, 'Halted');
    assert.equal(persisted?.haltedReason, 'infra_cap');
    assert.equal(persisted?.consecutiveInfraFailures, FSM_THRESHOLDS.maxConsecutiveInfraFailures);
    assert.deepEqual(
      store.seedIssues([{ issueNumber: 502, state: 'Halted', haltedReason: 'infra_cap' }], T0),
      { inserted: 1, skipped: 0 },
    );
  });
});
